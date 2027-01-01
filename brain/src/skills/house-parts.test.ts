// Kept claim supports must not become impossible build_structure substitutions.
import assert from "node:assert/strict";
import test from "node:test";
import prismarineBlock from "prismarine-block";
import { parseBuildStructureRequest } from "../../../src/actions/build-structure/contract.ts";
import { siteBreakRequest } from "../../../src/actions/build-structure/build-structure.ts";
import { createMovements, observeMineflayerBlock, packKey } from "../../../src/navigation/index.ts";
import { createFakeBot } from "../../../src/test-support/fake-bot/index.ts";
import { flatWorld } from "../../../src/test-support/navigation.ts";
import { planTemplate, stoppedAt, type HousePlan, type Materials, type Site } from "../building/plan.ts";
import { STYLES } from "../building/styles.ts";
import { classicTemplate, templateFor, type ClassicSize } from "../building/templates.ts";
import { withMaterialsKept } from "../gathering/materials-kept.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { buildParts, climbStock, spareCells } from "./house-parts.ts";
import { builds, contextFor } from "./skill-fixtures.test.ts";

for (const state of ["wrong", "correct", "unloaded", "abort"] as const) test(`a kept claim support is ${state}: the build respects its observed support`, async () => {
  const support = { x: 1, y: 64, z: 2 };
  const runtime = new FakeRuntime();
  runtime.world.set("1,64,2", state === "correct" ? "oak_planks" : "dirt");
  if (state === "unloaded") runtime.unloadedCells.add("1,64,2");
  const controller = new AbortController();
  if (state === "abort") {
    const read = runtime.cellsAt.bind(runtime);
    runtime.cellsAt = async (cells) => { const result = await read(cells); controller.abort(); return result; };
  }
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  let left: number | null = null;
  const context = contextFor(runtime, { signal: controller.signal });
  const result = await buildParts(context, plan, "my house", { reserved: [], keepAlways: [support], leave: (part) => { left = part; }, again: "; resume here", remadeNotes: [] });
  if (state === "correct") {
    assert.equal(result, null);
    assert.equal(left, null);
    assert.ok(runtime.submitted.length > 2);
  } else {
    assert.equal(result?.status, state === "abort" ? "stopped" : "failed");
    if (state !== "abort") assert.match(result?.status === "failed" ? result.detail : "", /claim sign.*support/iu);
    assert.equal(left, 0);
    assert.equal(runtime.submitted.length, 0);
  }
  assert.equal((await runStep({ skill: "go_to", x: 2, y: 64, z: 0 }, { ...context, signal: new AbortController().signal })).status, "done");
});

test("an iron door's upper cell is built with its door: no part sends the cell above as air", async () => {
  const runtime = new FakeRuntime();
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" }, { door: "iron_door" });
  const result = await buildParts(contextFor(runtime), plan, "my house", { reserved: [], leave: () => {}, again: "; resume here", remadeNotes: [] });
  assert.equal(result, null);
  const sent = runtime.submitted.filter((call) => call.tool === "build_structure").flatMap((call) => call.input.blocks as { x: number; y: number; z: number; block_name: string }[]);
  assert.deepEqual(sent.filter((cell) => cell.x === 0 && cell.y === 65 && cell.z === 2), [], "the upper cell of the iron door is never sent as air");
  assert.ok(sent.some((cell) => cell.x === 0 && cell.y === 64 && cell.z === 2 && cell.block_name === "iron_door"), "the iron door is sent");
});

// T6 (plan 2027-01-01-interview-haiku-texts): a house of more than one stage says the stage it stopped in; a one-stage build keeps its part.
test("stoppedAt names the stage of a four-stage house by its part, and the part of a one-stage build", () => {
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  assert.equal(plan.batches.length, 10);
  assert.equal(plan.stages.length, 4);
  assert.equal(stoppedAt(plan, 0), "stage 1 of 4 (floor)");
  // Each side of a stage boundary: a stage's last part names that stage, the next part names the next.
  assert.equal(stoppedAt(plan, 2), "stage 1 of 4 (floor)");
  assert.equal(stoppedAt(plan, 3), "stage 2 of 4 (walls)");
  assert.equal(stoppedAt(plan, 8), "stage 3 of 4 (roof)");
  assert.equal(stoppedAt(plan, 9), "stage 4 of 4 (finish)");
  const oneStage: HousePlan = { ...plan, stages: plan.stages.slice(0, 1) };
  assert.equal(stoppedAt(oneStage, 1), "part 2/10");
});

test("kept supports are refused to the movement policy", () => {
  const support = { x: 1, y: 64, z: 2 };
  const request = parseBuildStructureRequest({ blocks: [{ ...support, block_name: "oak_planks" }], keep: [support], remove_wrong_blocks: true });
  const { bot } = createFakeBot({ carried: { wooden_shovel: 1, dirt: 3 } });
  const dirt = observeMineflayerBlock(prismarineBlock(bot.registry).fromStateId(bot.registry.blocksByName.dirt!.defaultState, 0));
  const options = { isRequestedBreak: siteBreakRequest(request), ignoreRegionsOwnedBy: bot.username };
  assert.notEqual(createMovements(bot, options).evaluateBreak(dirt, support, flatWorld()).decision.kind, "prohibited");
  assert.equal(createMovements(bot, { ...options, protectedCells: new Set([packKey(1, 64, 2)]) }).evaluateBreak(dirt, support, flatWorld()).decision.kind, "prohibited", "production policy protects a keep cell even when its replacement is requested");
});

// A house with a region names it in every call and lists no earlier part; with none, every earlier part is listed, as before.
for (const region of [12, undefined] as const) test(`a house ${region === undefined ? "with no region lists every earlier part in its calls, as before" : "with a region names it in every call and lists no earlier part"}`, async () => {
  const support = { x: 1, y: 64, z: 2 };
  const runtime = new FakeRuntime();
  runtime.world.set("1,64,2", "oak_planks");
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  const result = await buildParts(contextFor(runtime), plan, "my house", { reserved: [], keepAlways: [support], leave: () => undefined, again: "; resume here", remadeNotes: [], ...(region !== undefined && { region }) });
  assert.equal(result, null);
  const inputs = runtime.submitted.filter((call) => call.tool === "build_structure").map((call) => call.input as { blocks: { x: number; y: number; z: number; block_name: string }[]; keep?: { x: number; y: number; z: number }[]; keep_region?: number });
  assert.ok(inputs.length > 2);
  if (region === undefined) {
    assert.equal(inputs.some((input) => input.keep_region !== undefined), false, "no region, no keep_region");
    const firstPart = inputs[0]!.blocks.filter((cell) => cell.block_name !== "air").map(({ x, y, z }) => ({ x, y, z }));
    assert.deepEqual(inputs[1]!.keep, [support, ...firstPart], "the second part keeps the claim and the first part's built cells");
    return;
  }
  for (const input of inputs) {
    assert.equal(input.keep_region, region);
    assert.deepEqual(input.keep, [support], "only the claim cells are listed: the runtime keeps the earlier parts by the region");
    assert.equal(parseBuildStructureRequest(input).keepRegion, region);
  }
});

/** The cells every build_structure input of a run lists, in order, with the spare cells left out. */
async function sentCells(spare: readonly { x: number; y: number; z: number }[]): Promise<{ x: number; y: number; z: number; block_name: string }[]> {
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  const runtime = new FakeRuntime();
  await buildParts(contextFor(runtime), plan, "my house", { reserved: [], leave: () => {}, again: "; resume here", remadeNotes: [], spare });
  return builds(runtime).flatMap((call) => call.blocks);
}

const sameAt = (left: { x: number; y: number; z: number }, right: { x: number; y: number; z: number }) => left.x === right.x && left.y === right.y && left.z === right.z;

test("a spared air cell is left out of every part and the final check: a chest stands there", async () => {
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  const spared = plan.batches.flat().find((cell) => cell.block === "air")!;
  const unspared = await sentCells([]);
  assert.ok(unspared.some((cell) => sameAt(cell, spared)), "precondition: the cell is built without a spare");
  assert.deepEqual(await sentCells([spared]), unspared.filter((cell) => !sameAt(cell, spared)), "every other cell is still listed, in its order");
});

test("a door of another wood is sent to the builder facing into the house, at every side of the site", async () => {
  for (const [facing, inward] of [["north", "south"], ["south", "north"], ["east", "west"], ["west", "east"]] as const) {
    const runtime = new FakeRuntime();
    const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing }, { door: "birch_door" });
    assert.equal(await buildParts(contextFor(runtime), plan, "my house", { reserved: [], leave: () => {}, again: "; resume here", remadeNotes: [] }), null);
    const doors = builds(runtime).flatMap((call) => call.blocks).filter((cell) => cell.block_name === "birch_door");
    assert.ok(doors.length > 0 && doors.every((cell) => cell.facing === inward), `${facing}: ${JSON.stringify(doors)}`);
  }
});

test("a spare cell that is not air is still built: only air cells are spared", async () => {
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  const wall = plan.batches.flat().find((cell) => cell.block !== "air")!;
  assert.deepEqual(await sentCells([wall]), await sentCells([]));
});

test("spareCells reads nothing without the bot's name or the house's dimension, and reads its chests inside the box otherwise", async () => {
  const box = { min: { x: -5, y: 60, z: -5 }, max: { x: 5, y: 70, z: 5 } };
  const door = { x: 0, y: 64, z: 2 };
  const runtime = new FakeRuntime();
  runtime.containers = [{ x: 0, y: 65, z: 1, blockName: "minecraft:chest", slotCount: 27, usedSlots: 0 }, { x: 50, y: 64, z: 50, blockName: "minecraft:chest", slotCount: 27, usedSlots: 0 }];
  assert.deepEqual(await spareCells(contextFor(runtime), box, door, "minecraft:overworld"), [], "no bot name: nothing read");
  assert.deepEqual(await spareCells(contextFor(runtime, { self: "Ayla" }), box, door, undefined), [], "no dimension: nothing read");
  assert.deepEqual(runtime.containerQueries, []);
  assert.deepEqual(await spareCells(contextFor(runtime, { self: "Ayla" }), box, door, "minecraft:overworld"), [{ x: 0, y: 65, z: 1 }], "only the chest inside the box");
});

/** The cells every build_structure input lists for a house whose world holds `world` (name by `x,y,z`), with the bot's runtime as `setup` left it. */
async function sentWith(world: Readonly<Record<string, string>>, setup: (runtime: FakeRuntime) => void = () => {}): Promise<{ x: number; y: number; z: number; block_name: string }[]> {
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  const runtime = new FakeRuntime();
  for (const [key, name] of Object.entries(world)) runtime.world.set(key, name);
  setup(runtime);
  await buildParts(contextFor(runtime), plan, "my house", { reserved: [], leave: () => {}, again: "; resume here", remadeNotes: [] });
  return builds(runtime).flatMap((call) => call.blocks);
}

test("a light block in a planned air cell is left out of every part and the final check: the torch stays", async () => {
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  const cell = plan.batches.flat().find((planned) => planned.block === "air")!;
  const unlit = await sentWith({});
  assert.ok(unlit.some((sent) => sameAt(sent, cell)), "precondition: the cell is built without a torch");
  assert.deepEqual(await sentWith({ [`${cell.x},${cell.y},${cell.z}`]: "torch" }), unlit.filter((sent) => !sameAt(sent, cell)), "every other cell is still listed, in its order");
});

test("a block with no light in a planned air cell is still listed: only light is kept", async () => {
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  const cell = plan.batches.flat().find((planned) => planned.block === "air")!;
  const stone = await sentWith({ [`${cell.x},${cell.y},${cell.z}`]: "stone" });
  assert.ok(stone.some((sent) => sameAt(sent, cell)), "the cell holding stone is still listed");
  assert.deepEqual(stone, await sentWith({}));
});

test("a failed light read sends the parts as today: the torch cell is listed", async () => {
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  const cell = plan.batches.flat().find((planned) => planned.block === "air")!;
  const failing = (runtime: FakeRuntime) => { runtime.blocksIn = async () => { throw new Error("view_blocks failed"); }; };
  assert.deepEqual(await sentWith({ [`${cell.x},${cell.y},${cell.z}`]: "torch" }, failing), await sentWith({}));
});

test("every house part asks its build to refill the holes its routes dug", async () => {
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  const runtime = new FakeRuntime();
  await buildParts(contextFor(runtime), plan, "my house", { reserved: [], leave: () => {}, again: "; resume here", remadeNotes: [] });
  const calls = runtime.submitted.filter((call) => call.tool === "build_structure");
  assert.ok(calls.length > 0, "precondition: the house sends build_structure calls");
  assert.deepEqual(calls.map((call) => call.input.refill_route_digs), calls.map(() => true), "each input carries refill_route_digs: true");
});

for (const liquidOrFire of ["lava", "fire"] as const) test(`${liquidOrFire} in a planned air cell is still listed and built over: a replaceable block is no light to keep`, async () => {
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  const cell = plan.batches.flat().find((planned) => planned.block === "air")!;
  const listed = await sentWith({ [`${cell.x},${cell.y},${cell.z}`]: liquidOrFire });
  assert.ok(listed.some((sent) => sameAt(sent, cell)), "the cell is listed in the part and the final check");
  assert.deepEqual(listed, await sentWith({}), "every input is the same as with no block in the cell");
});

test("lava whose kind in the read carries no replaceable tag (a 1.19.4 read) is still listed and built over", async () => {
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  const cell = plan.batches.flat().find((planned) => planned.block === "air")!;
  const listed = await sentWith({ [`${cell.x},${cell.y},${cell.z}`]: "lava" }, (runtime) => { runtime.blockTags = { ...runtime.blockTags, lava: [] }; });
  assert.ok(listed.some((sent) => sameAt(sent, cell)), "the cell is listed although the read's lava kind has no tag");
  assert.deepEqual(listed, await sentWith({}), "every input is the same as with no block in the cell");
});

const SITE = { door: { x: 0, y: 64, z: 2 }, facing: "north" as const };
/** A style's classic house of `size`, planned from its template as `build` plans it. */
const classicPlan = (style: string, size: ClassicSize, site: Site, materials: Materials = {}): HousePlan => planTemplate(classicTemplate(style, size)!, site, materials);
const MEDIEVAL_SMALL = (): HousePlan => classicPlan("medieval", "small", SITE);

/** The scaffold list in force when a build_structure was sent, with the progress line it was sent under. */
interface Send { readonly part: string; readonly scaffold: readonly string[]; readonly blocks: readonly string[] }

/**
 * Records each build_structure send (its progress line and the scaffold list at that moment) and returns the progress
 * callback to give the context; `onSend` runs after each send is recorded (a cancel, a failure for a later part).
 */
function recordSends(runtime: FakeRuntime, onSend: (part: string) => void = () => {}): { readonly sends: Send[]; readonly progress: (fact: string) => void } {
  const sends: Send[] = [];
  let part = "";
  const place = runtime.succeedEffects.build_structure;
  runtime.succeedEffects.build_structure = (input) => {
    sends.push({ part, scaffold: runtime.snapshot.policy?.scaffoldBlocks ?? [], blocks: (input.blocks as { block_name: string }[]).map((cell) => cell.block_name) });
    place?.(input);
    onSend(part);
  };
  return { sends, progress: (fact) => { part = fact; } };
}

/** The send of the part a progress line ends with (`part 8/10`). */
const sendOf = (sends: readonly Send[], part: string): Send => {
  const found = sends.find((send) => send.part.endsWith(part));
  assert.ok(found !== undefined, `precondition: ${part} is sent`);
  return found;
};

/** The audit of a build_structure that left `count` cells with nothing solid to place against. */
const nothingToPlaceAgainst = (count: number) => ({ structure: { placed: 0, dug: 0, left: [{ reason: "nothing_to_place_against", count, named: [] }], missing: [] } });

/** Fails each build_structure sent for `part` (`part 8/10`) with `result` (and `error`), armed before that progress line is recorded. */
function failingPart(runtime: FakeRuntime, part: number, result: Readonly<Record<string, unknown>>, record: (fact: string) => void, error = `[BUILD_INCOMPLETE] ${part} cells still wrong`): (fact: string) => void {
  return (fact) => {
    if (fact.endsWith(`part ${part}/10`)) runtime.failNext.build_structure = { error, result };
    record(fact);
  };
}

/** The house built as `build` builds it: the parts inside `withMaterialsKept` over its bill, given `progress`. */
function keptBuild(runtime: FakeRuntime, plan: HousePlan, progress: (fact: string) => void, signal = new AbortController().signal) {
  const context = contextFor(runtime, { progress, signal });
  return withMaterialsKept(runtime, plan.bill.map((entry) => entry.item), (release) => buildParts(context, plan, "my house", { reserved: [], leave: () => {}, again: "; resume here", remadeNotes: [], release }));
}

const withScaffold = (runtime: FakeRuntime, scaffoldBlocks: readonly string[], inventory: readonly { name: string; count: number }[]) => {
  runtime.snapshot = { ...runtime.snapshot, inventory, policy: { revision: "r1", digStraightDown: false, scaffoldBlocks } };
  return runtime;
};

test("climbStock: the air is no height, and a top at y 67 (3 above the door) needs no climb, y 68 needs one", () => {
  const cell = (y: number, block = "oak_planks") => ({ x: 0, y, z: 0, block });
  assert.equal(climbStock([cell(67)], 64), 0);
  assert.equal(climbStock([cell(68)], 64), 1);
  assert.equal(climbStock([cell(68, "air"), cell(67)], 64), 0, "an air cell at the top is no part of the house");
});

test("climbStock at door y 64 is 12 for a medieval house of either size, and covers every shipped style and size: at least the count the measured houses needed (the Spec's table)", () => {
  for (const size of ["small", "medium"] as const) assert.equal(climbStock(classicPlan("medieval", size, SITE).cells, SITE.door.y), 12, size);
  // Counted by the plan's probe (the real planner on the fake world): medieval and rustic 5 small, 10 medium; japanese 1 small, 3 medium.
  const measured: Readonly<Record<string, Readonly<Record<string, number>>>> = { medieval: { small: 5, medium: 10 }, rustic: { small: 5, medium: 10 }, japanese: { small: 1, medium: 3 } };
  assert.deepEqual([...STYLES.keys()].sort(), Object.keys(measured).sort());
  for (const [style, sizes] of Object.entries(measured)) for (const [size, needed] of Object.entries(sizes)) {
    const plan = classicPlan(style, size as ClassicSize, SITE);
    assert.ok(climbStock(plan.cells, SITE.door.y) >= needed, `${style} ${size}: ${climbStock(plan.cells, SITE.door.y)} < ${needed}`);
  }
});

// The medieval small house places 16 cobblestone in part 1 (the one under the door included, which part 3 lists again with
// the door) and none in a later part, so from part 4 on what is carried is spare; part 8 climbs 3, parts 1 to 7 none.
// The "on" rows are red on code that never releases; the "off" row passes there too: a control (test-writing T9).
for(const [part, carried, spare] of [[1, 16, false], [1, 17, true], [8, 3, true]] as const)test(`part ${part} with ${carried} cobblestone carried is sent with cobblestone ${spare ? "on" : "off"} the list: it is spare from what this part and the later ones place, one more at least`, async () => {
  const runtime = withScaffold(new FakeRuntime(), ["dirt", "cobblestone"], [{ name: "cobblestone", count: carried }]);
  const { sends, progress } = recordSends(runtime);
  assert.equal(await keptBuild(runtime, MEDIEVAL_SMALL(), progress), null);
  assert.equal(sendOf(sends, `part ${part}/10`).scaffold.includes("cobblestone"), spare);
  assert.deepEqual(runtime.snapshot.policy?.scaffoldBlocks, ["dirt", "cobblestone"], "after the build the list is the original");
});

test("what is spare is read before each part: planks spent before part 8 take them off the list again for part 8", async () => {
  const runtime = withScaffold(new FakeRuntime(), ["dirt", "oak_planks"], [{ name: "oak_planks", count: 36 }]);
  const { sends, progress } = recordSends(runtime, (part) => { if (part.endsWith("part 7/10")) runtime.addItem("oak_planks", -32); });
  assert.equal(await keptBuild(runtime, MEDIEVAL_SMALL(), progress), null);
  assert.ok(sendOf(sends, "part 7/10").scaffold.includes("oak_planks"), "36 carried: spare at part 7 (it places 8 and the rest)");
  assert.ok(!sendOf(sends, "part 8/10").scaffold.includes("oak_planks"), "4 carried: part 8 places 2 and climbs 3, so 5 are needed and 4 is not spare");
});

test("the other side of that bound: 5 planks carried at part 8 are spare, one more than the 4 the part and its climb need", async () => {
  const runtime = withScaffold(new FakeRuntime(), ["dirt", "oak_planks"], [{ name: "oak_planks", count: 36 }]);
  const { sends, progress } = recordSends(runtime, (part) => { if (part.endsWith("part 7/10")) runtime.addItem("oak_planks", -31); });
  assert.equal(await keptBuild(runtime, MEDIEVAL_SMALL(), progress), null);
  assert.ok(sendOf(sends, "part 8/10").scaffold.includes("oak_planks"), "5 carried: part 8 places 2 and climbs 3, so 5 are spare");
});

test("a dirt roof carried in its exact count is off the list while the parts that place it stand, and back on the list after the last of them", async () => {
  const plan = classicPlan("medieval", "small", SITE, { roof: "dirt" });
  const placing = plan.batches.flatMap((batch, index) => batch.some((cell) => cell.block === "dirt") ? [index + 1] : []);
  const last = Math.max(...placing);
  assert.ok(last < plan.batches.length, "precondition: a later part does not place dirt");
  const runtime = withScaffold(new FakeRuntime(), ["dirt", "cobblestone"], plan.bill.map(({ item, count }) => ({ name: item, count })));
  // The parts take what they place: what is carried stays what is still to place.
  runtime.placesBuiltBlocks();
  const { sends, progress } = recordSends(runtime);
  assert.equal(await keptBuild(runtime, plan, progress), null);
  for (const part of placing) assert.ok(!sendOf(sends, `part ${part}/${plan.batches.length}`).scaffold.includes("dirt"), `part ${part} places dirt: off the list`);
  assert.ok(sendOf(sends, `part ${last + 1}/${plan.batches.length}`).scaffold.includes("dirt"), "the part after the last dirt part: dirt is on the list");
});

// An iron door goes last with the cobblestone under it, so the last part places one. The first cell checked climbs nothing
// (one more at least): 1 carried is what the last part places and stays off the list, 2 carried are spare.
// T6: a final check that stops keeps its check number (`final check N/M`), it does not name a stage.
test("a final check that stops says final check, with its number, and not a stage", async () => {
  const plan = classicPlan("medieval", "small", SITE, { door: "iron_door" });
  const runtime = withScaffold(new FakeRuntime(), ["dirt", "cobblestone"], [{ name: "cobblestone", count: 2 }]);
  const result = await keptBuild(runtime, plan, (fact) => {
    if (fact.startsWith("checking every block")) runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  });
  assert.ok(result !== null && result.status === "failed", "precondition: the final check stops");
  assert.match(result.detail, /stopped at final check 1\/\d+: \[BUILD_INCOMPLETE\]/u);
  assert.doesNotMatch(result.detail, /stage \d of/u);
});

for (const [carried, spare] of [[1, false], [2, true]] as const) test(`the final check counts as the last part: with ${carried} cobblestone carried and the iron door's doorstep in the last part, the first check is sent with cobblestone ${spare ? "on" : "off"} the list`, async () => {
  const plan = classicPlan("medieval", "small", SITE, { door: "iron_door" });
  assert.equal(plan.batches.at(-1)!.filter((cell) => cell.block === "cobblestone").length, 1, "precondition: the last part places one cobblestone");
  const runtime = withScaffold(new FakeRuntime(), ["dirt", "cobblestone"], [{ name: "cobblestone", count: carried }]);
  const { sends, progress } = recordSends(runtime);
  assert.equal(await keptBuild(runtime, plan, progress), null);
  const first = sends.find((send) => send.part.startsWith("checking every block"));
  assert.ok(first !== undefined, "precondition: the final check is sent");
  assert.equal(first.scaffold.includes("cobblestone"), spare);
});

test("a part stopped for want of a block to stand on (nothing to place against, or a route refusal) names get_items with the climb count and the first block of the list, unless a block of the list is carried", async () => {
  const route = { structure: { placed: 0, dug: 0, left: [{ reason: "refused", count: 1, named: [{ x: 1, y: 70, z: 1, cause: "route" }] }], missing: [] } };
  const holds = { structure: { placed: 0, dug: 0, left: [{ reason: "holds_another_block", count: 1, named: [] }], missing: [] } };
  const short = { structure: { placed: 0, dug: 0, left: [{ reason: "block_not_carried", count: 1, named: [] }, ...nothingToPlaceAgainst(3).structure.left], missing: [{ block: "cobblestone", count: 1 }] } };
  const lifted = MEDIEVAL_SMALL();
  const fetchDirt = "; you carry too few spare blocks to climb with: get_items 12 dirt";
  const cases: { readonly name: string; readonly carried: readonly { name: string; count: number }[]; readonly result: Readonly<Record<string, unknown>>; readonly climb: boolean; readonly list?: readonly string[]; readonly says?: string; readonly plan?: HousePlan; readonly error?: string; readonly setUp?: (runtime: FakeRuntime) => void; readonly atPart?: (runtime: FakeRuntime) => void }[] = [
    { name: "nothing to place against", carried: [{ name: "diorite", count: 10 }], result: nothingToPlaceAgainst(3), climb: true },
    // Cobblestone carried is on the list (no later part places it, so it is spare): a block of the list carried, no climb to name.
    { name: "a block of the list carried", carried: [{ name: "diorite", count: 10 }, { name: "cobblestone", count: 3 }], result: nothingToPlaceAgainst(3), climb: false },
    { name: "a route refusal", carried: [{ name: "diorite", count: 10 }], result: route, climb: true },
    { name: "a holds-another-block group", carried: [{ name: "diorite", count: 10 }], result: holds, climb: false },
    { name: "one dirt carried", carried: [{ name: "diorite", count: 10 }, { name: "dirt", count: 1 }], result: nothingToPlaceAgainst(3), climb: false },
    // The cells are unsupported because a block of the house ran out: the audit names it, a climb block would not help.
    { name: "a block of the house not carried as well", carried: [{ name: "diorite", count: 10 }], result: short, climb: false },
    { name: "a lost tool that cannot be made again", carried: [{ name: "diorite", count: 10 }], result: nothingToPlaceAgainst(3), climb: false, error: "[TOOL_TIER_LOST] stone_pickaxe was lost at 1,70,1; family: pickaxe;", setUp: (runtime) => { runtime.notDropped = new Set(["wooden_pickaxe"]); } },
    // The door 10 higher: the house's top is within reach of it, so no climb to name.
    { name: "a house whose top is within reach", carried: [{ name: "diorite", count: 10 }], result: nothingToPlaceAgainst(3), climb: false, plan: { ...lifted, site: { ...lifted.site, door: { ...lifted.site.door, y: lifted.site.door.y + 10 } } } },
    { name: "a status that cannot be read", carried: [{ name: "diorite", count: 10 }], result: nothingToPlaceAgainst(3), climb: false, atPart: (runtime) => { runtime.status = () => Promise.reject(new Error("view_status failed")); } },
    { name: "an empty list setting", carried: [{ name: "diorite", count: 10 }], result: nothingToPlaceAgainst(3), climb: true, list: [], says: "; no block to climb with: scaffold_blocks names none outside the materials still to place" },
  ];
  // The rows with `climb` are red on code with no climb text; the others pass there too: controls (test-writing T9).
  for (const scenario of cases) {
    const runtime = withScaffold(new FakeRuntime(), scenario.list ?? ["dirt", "cobblestone"], scenario.carried);
    scenario.setUp?.(runtime);
    const { progress } = recordSends(runtime);
    const failing = failingPart(runtime, 8, scenario.result, progress, scenario.error);
    const failed = await keptBuild(runtime, scenario.plan ?? MEDIEVAL_SMALL(), (fact) => {
      failing(fact);
      if (fact.endsWith("part 8/10")) scenario.atPart?.(runtime);
    });
    assert.equal(failed?.status, "failed", scenario.name);
    assert.match(failed.detail, /stopped at stage 3 of 4 \(roof\)/u, scenario.name);
    assert.equal(failed.detail.endsWith(`${scenario.says ?? fetchDirt}; resume here`), scenario.climb, `${scenario.name}: ${failed.detail}`);
    assert.equal(/to climb with/u.test(failed.detail), scenario.climb, scenario.name);
  }
});

const DIRT_ROOF = classicPlan("medieval", "small", SITE, { roof: "dirt" });
/** The dirt a dirt-roofed small house places from part 8 on. */
const DIRT_FROM_PART_8 = DIRT_ROOF.batches.slice(7).flat().filter((cell) => cell.block === "dirt").length;

/** A house whose list's first block is withheld for it at part 8: what is carried, and the count of that block to fetch (the climb counts 12). */
const WITHHELD: readonly { readonly name: string; readonly plan: HousePlan; readonly list: readonly string[]; readonly carried: readonly { name: string; count: number }[]; readonly block: string; readonly count: number }[] = [
  // 3 oak planks carried: part 8 places 2 and the climb counts the house's 12, so 11 more make 14 (the climb clause counts the whole house).
  { name: "a list whose every name is withheld for the house", plan: MEDIEVAL_SMALL(), list: ["oak_planks"], carried: [{ name: "oak_planks", count: 3 }], block: "oak_planks", count: 11 },
  // The deepslate is still listed, and no surface gives it: the setting's first block is named, not that one.
  { name: "a house of dirt and cobblestone with neither spare", plan: DIRT_ROOF, list: ["dirt", "cobblestone", "cobbled_deepslate"], carried: [{ name: "diorite", count: 10 }], block: "dirt", count: DIRT_FROM_PART_8 + 12 },
];

for (const withheld of WITHHELD) test(`${withheld.name}: the climb names the first block of the setting and the count to get, and the house built after that fetch ends with the list as it was`, async () => {
  const runtime = withScaffold(new FakeRuntime(), withheld.list, withheld.carried);
  const { sends, progress } = recordSends(runtime);
  const failed = await keptBuild(runtime, withheld.plan, failingPart(runtime, 8, nothingToPlaceAgainst(3), progress));
  assert.equal(failed?.status, "failed", JSON.stringify(failed));
  assert.ok(failed.detail.endsWith(`; you carry too few spare blocks to climb with: get_items ${withheld.count} ${withheld.block}; resume here`), failed.detail);
  runtime.addItem(withheld.block, withheld.count);
  delete runtime.failNext.build_structure;
  sends.length = 0;
  assert.equal(await keptBuild(runtime, withheld.plan, progress), null);
  assert.ok(sendOf(sends, "part 8/10").scaffold.includes(withheld.block), "what the text named is enough: the block is on the list at part 8");
  assert.deepEqual(runtime.snapshot.policy?.scaffoldBlocks, withheld.list);
});

/**
 * How a build leaves at part 9, and what each way needs: what the runtime does there, what is carried besides the house's
 * blocks, and what the build ends as ("throws": the call throws).
 */
const EXITS: readonly { readonly name: string; readonly ends: "done" | "failed" | "stopped" | "throws"; readonly error?: string; readonly carried?: readonly { name: string; count: number }[]; readonly setUp?: (runtime: FakeRuntime, controller: AbortController) => void; readonly at?: (controller: AbortController) => void }[] = [
  { name: "a part that fails", ends: "failed", error: "[BUILD_INCOMPLETE] 1 cell still wrong" },
  { name: "a stop", ends: "stopped", at: (controller) => controller.abort() },
  { name: "a call that throws", ends: "throws", at: () => { throw new Error("the runtime dropped the call"); } },
  { name: "a tool lost and a spare one carried", ends: "done", error: "[TOOL_TIER_LOST] stone_pickaxe was lost at 1,70,1; family: pickaxe;", carried: [{ name: "stone_pickaxe", count: 1 }] },
  { name: "a tool lost that cannot be made again", ends: "failed", error: "[TOOL_TIER_LOST] stone_pickaxe was lost at 1,70,1; family: pickaxe;", setUp: (runtime) => { runtime.notDropped = new Set(["wooden_pickaxe"]); } },
  { name: "a stop while the lost tool is made again", ends: "stopped", error: "[TOOL_TIER_LOST] stone_pickaxe was lost at 1,70,1; family: pickaxe;", setUp: (runtime, controller) => { runtime.succeedEffects.collect_block = () => controller.abort(); } },
];

// Part 1 needs 36 oak planks and 16 cobblestone: with 36 planks and 1 cobblestone carried, part 1 sends the list with dirt only, and
// from part 4 the planks and the cobblestone are on it. Each way out gives the list back as it started. Every row is red on the old code (it never releases).
for (const exit of EXITS) test(`${exit.name} at part 9 leaves the scaffold list as the build found it, after part 9 was sent with the oak planks and the cobblestone back on it`, async () => {
  const start = ["dirt", "oak_planks", "cobblestone"];
  const runtime = withScaffold(new FakeRuntime(), start, [{ name: "cobblestone", count: 1 }, { name: "oak_planks", count: 36 }, ...(exit.carried ?? [])]);
  const controller = new AbortController();
  exit.setUp?.(runtime, controller);
  const { progress } = recordSends(runtime, (part) => { if (part.endsWith("part 9/10")) exit.at?.(controller); });
  let armed = exit.error !== undefined;
  const run = keptBuild(runtime, MEDIEVAL_SMALL(), (fact) => {
    if (armed && fact.endsWith("part 9/10")) {
      armed = false;
      runtime.failNext.build_structure = { error: exit.error! };
    }
    progress(fact);
  }, controller.signal);
  if (exit.ends === "throws") await assert.rejects(run, /dropped the call/u);
  else assert.equal((await run)?.status ?? "done", exit.ends, JSON.stringify(await run));
  assert.ok(runtime.scaffoldSettings.some((listed) => listed.join() === "dirt,oak_planks,cobblestone"), "part 9 is sent with the oak planks and the cobblestone back on the list: no later part places cobblestone");
  assert.deepEqual(runtime.snapshot.policy?.scaffoldBlocks, start, "the list is the one the build started with");
});
