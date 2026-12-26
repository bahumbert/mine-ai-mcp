// House claims across preparation, construction, cancellation and improvement.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema, type Step } from "../actions.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { billOfMaterials } from "../building/blueprint.ts";
import { houseBox } from "../building/house-site.ts";
import { builderStand, planTemplate } from "../building/plan.ts";
import { stageCells } from "../building/stage-progress.ts";
import { TEMPLATES } from "../building/templates.ts";
import { memoryNote, recall } from "../memory.ts";
import type { KnownPlace } from "../mind.ts";
import type { Position, SignReading } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult, type UnfinishedHouse } from "../skills.ts";
import { FakeRuntime, SMALL_MEDIEVAL_HOUSE } from "../testing.ts";
import { contextFor, HOUSE_RECIPES, SIGNED_MEDIEVAL, SIGNED_TEMPLATES } from "./skill-fixtures.test.ts";

const STEP = { skill: "build", structure: "house", size: "small" } as const;
const SITE = { door: { x: 0, y: 64, z: 2 }, facing: "north" } as const;
const SPOT = planTemplate(SIGNED_MEDIEVAL, SITE).sign!;
const EMPTY: SignReading["front"] = ["", "", "", ""];
/** The game's sign recipe (6 planks and a stick make 3, as `claim-sign.test.ts` writes it) and the stick's (`HOUSE_RECIPES`). */
const SIGN_RECIPES = { oak_sign: { makes: 3, needs: [{ item: "oak_planks", count: 6 }, { item: "stick", count: 1 }] }, stick: HOUSE_RECIPES.stick };

/** Script the read separately: FakeRuntime's place_sign success does not observe a block or text. */
function sign(front: SignReading["front"] = EMPTY): SignReading {
  return { position: SPOT.position, block: "oak_sign", known: true, front, back: EMPTY };
}

/** The shared brain runtime supplies action results; claim reads use T6's measured sign envelope. */
function setup() {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [...SMALL_MEDIEVAL_HOUSE, { name: "oak_sign", count: 1 }] };
  runtime.blockTags = { ...runtime.blockTags, air: ["air", "replaceable"], oak_sign: ["standing_signs"], oak_wall_sign: ["wall_signs"] };
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  const places: KnownPlace[] = [];
  const controller = new AbortController();
  const context = contextFor(runtime, {
    self: "Ayla", style: "medieval", templates: SIGNED_TEMPLATES, building, signal: controller.signal,
    body: new Body(runtime, () => {}, INSTANT_TYPING), remember: (place) => places.push(place),
    signLines: async () => ["Welcome"],
  });
  return { runtime, building, places, controller, context };
}

/** The runtime confirms the block before a cut write; reading, rather than the fake success, decides the fill. */
function blankAfterPlacement(runtime: FakeRuntime) {
  runtime.failNext.place_sign = {
    error: "[PLACE_SIGN_TEXT_UNCONFIRMED] Read the sign before filling.",
    result: { status: "partial", sign: { target: SPOT.position, block: "oak_sign", facing: "north", attach: "ground", lines: ["Ayla", "Welcome", "", ""], confirmed: false, placed: true } },
    effect: () => { runtime.signs = [sign()]; runtime.failures.place_sign = "[PLACE_SIGN_NO_EDITOR] Read the sign before filling."; },
  };
}

test("the claim runs after the site is prepared, before part 1, line 1 = self", async () => {
  const { runtime, context, places } = setup();
  runtime.world.set("0,64,3", "dirt");
  runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory, { name: "wooden_shovel", count: 1 }] };
  const result = await runStep(STEP, context);
  assert.equal(result.status, "done", JSON.stringify(result));
  const claim = runtime.submitted.findIndex(({ tool }) => tool === "place_sign");
  const builds = runtime.submitted.flatMap(({ tool }, index) => tool === "build_structure" ? [index] : []);
  assert.ok(builds[0]! < claim && claim < builds[1]!, "prepare, claim, part 1");
  // a sign that waits for no support goes up once, from where the bot stands
  assert.equal(runtime.submitted.filter(({ tool }) => tool === "place_sign").length, 1);
  assert.equal(runtime.submitted.some(({ tool }) => tool === "navigate"), false);
  assert.deepEqual(runtime.submitted[claim]?.input.lines, ["Ayla", "Welcome"]);
  assert.equal(places[0]?.house?.owner, "Ayla");
  assert.equal(places[0]?.house?.dimension, "minecraft:overworld");
  assert.match(result.status === "done" ? result.detail : "", /claim sign placed: Ayla/u);
  assertKept(runtime, [SPOT.position, SPOT.support], claim + 1);
});

for (const requester of ["Alex", undefined]) test(`an ordered house keeps its requester owner on resume under ${requester ?? "an own goal"}`, async () => {
  const { runtime, context, building, places } = setup();
  runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] Interrupted part." };
  assert.equal((await runStep(STEP, { ...context, requester: "Steve" })).status, "failed");
  assert.equal(building.unfinished?.owner, "Steve");
  assert.equal(building.unfinished?.dimension, "minecraft:overworld");
  const resumed = recall([memoryNote({ kind: "unfinished_house", house: building.unfinished }).context], { places: 8, lately: 5, farms: 4, times: 3 }).unfinished;
  building.unfinished = resumed;
  runtime.submitted.length = 0;
  const result = await runStep(STEP, { ...context, requester });
  assert.equal(result.status, "done");
  assert.deepEqual(runtime.submitted.find(({ tool }) => tool === "place_sign")?.input.lines, ["Steve", "Welcome"]);
  assert.equal(places[0]?.house?.owner, "Steve");
  assert.equal(places[0]?.own, undefined);
  assert.match(places[0]?.name ?? "", /for Steve$/u);
});

for (const failure of ["refusal", "throw", "read throws", "part failure"]) test(`a claim ${failure} preserves the house result and its claim clause`, async () => {
  const { runtime, context, building, places } = setup();
  const partFails = failure === "part failure";
  if (failure === "refusal" || partFails) runtime.failures.place_sign = "[PLACE_SIGN_NO_EDITOR] Inspect the sign.";
  else if (failure === "throw") runtime.throwNext.place_sign = "claim transport failed";
  else runtime.readSigns = async () => { throw new Error("sign read failed"); };
  if (partFails) runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] Part could not finish." };
  const result = await runStep(STEP, context);
  assert.equal(result.status, partFails ? "failed" : "done");
  assert.equal(places.length, partFails ? 0 : 1);
  if (partFails) {
    assert.equal(building.unfinished?.owner, "Ayla");
    assert.match(result.status === "failed" ? result.detail : "", /Part could not finish/u);
  } else assert.equal(building.unfinished, null);
  assert.match(result.detail, failure === "throw" ? /claim sign placed:/u : /no claim sign yet:/u);
  if (failure !== "throw") assert.doesNotMatch(result.detail, /the build is complete/u, "a house whose claim sign is still to write is not finished");
});

for (const blank of [false, true]) test(`a resumed ${blank ? "blank" : "standing"} wall claim retains its attachment for improvement`, async () => {
  const { runtime, context, building, places } = setup();
  runtime.signs = [{ ...sign(blank ? EMPTY : ["Ayla", "", "", ""]), block: "oak_wall_sign" }];
  const claim = { position: SPOT.position, facing: "north", attach: "wall", placed: true } as const;
  // The roof is dirt: carried, or the stage that places it ends the step before the house is whole.
  runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory, { name: "dirt", count: 100 }] };
  runtime.world.set("1,64,2", "oak_planks");
  building.unfinished = { kind: "small medieval house", site: SITE, part: 0, prepared: true, owner: "Ayla", dimension: "minecraft:overworld", materials: { roof: "dirt" }, claim };
  assert.equal((await runStep(STEP, context)).status, "done");
  assert.deepEqual(places[0]?.house?.claim, claim);
  runtime.world.set("1,64,2", "oak_planks");
  runtime.submitted.length = 0;
  assert.equal((await runStep({ skill: "improve_house", roles: ["roof"] }, { ...context, ownHouse: () => places[0]! })).status, "done");
  assertKept(runtime, [SPOT.position, SPOT.wall]);
});

for (const staysBlank of [false, true]) test(`a sign left blank before part 1: ${staysBlank ? "still blank after the end pass, house done" : "filled at the end pass"}`, async () => {
  const { runtime, context, places } = setup();
  blankAfterPlacement(runtime);
  context.body.onAction = (tool) => { if (tool === "build_structure" && !staysBlank) delete runtime.failures.place_sign; };
  const result = await runStep(STEP, context);
  assert.equal(result.status, "done");
  const last = runtime.submitted.at(-1)!;
  assert.equal(last.tool, "place_sign", "one final fill follows the house audit");
  assert.equal(last.input.fill_blank, true);
  assert.match(result.status === "done" ? result.detail : "", staysBlank ? /no claim sign yet:.*blank/iu : /claim sign placed: Ayla/u);
  const house = places[0]?.house;
  assert.deepEqual(house?.claim, { position: SPOT.position, facing: "north", attach: "ground", placed: true });
  const recalled = recall([memoryNote({ kind: "place", place: places[0]! }).context], { places: 8, lately: 5, farms: 4, times: 3 });
  assert.deepEqual(recalled.places[0]?.house, house, "the claim survives a restart");
  assert.equal((await runStep({ skill: "go_to", x: 0, y: 64, z: 0 }, context)).status, "done", "the next action can use the body");
});

test("abort during the claim: unfinished at part 0, the resume builds and claims", async () => {
  const { runtime, context, controller, building, places } = setup();
  blankAfterPlacement(runtime);
  runtime.failNext.place_sign = { ...runtime.failNext.place_sign!, effect: () => { runtime.signs = [sign()]; controller.abort(); } };
  assert.equal((await runStep(STEP, context)).status, "stopped");
  assert.equal(building.unfinished?.part, 0);
  assert.equal(building.unfinished?.prepared, true);
  assert.equal(building.unfinished?.owner, "Ayla");
  assert.equal(building.unfinished?.claim?.placed, true);
  assert.equal(runtime.submitted.some(({ tool }) => tool === "build_structure"), false);
  assert.equal(places.length, 0);
  assert.equal((await runStep(STEP, { ...context, requester: "Alex", signal: new AbortController().signal })).status, "done");
  assert.equal(building.unfinished, null);
  assert.equal(runtime.submitted.filter(({ tool }) => tool === "place_sign").at(-1)?.input.fill_blank, true);
  assert.equal(places[0]?.own, true);
});

test("the new house's bill includes one sign; a resume's does not", async () => {
  const { runtime, context, building } = setup();
  runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL_HOUSE };
  runtime.itemFamilies = { sign: ["oak_sign"] };
  runtime.recipes = SIGN_RECIPES;
  const fresh = await runStep(STEP, context);
  assert.equal(fresh.status, "failed");
  assert.match(fresh.status === "failed" ? fresh.detail : "", /missing 1 oak_sign/u);
  assert.equal(runtime.submitted.length, 0);
  building.unfinished = { kind: "small medieval house", site: SITE, part: 0, prepared: true, owner: "Ayla", dimension: "minecraft:overworld" };
  const resumed = await runStep(STEP, context);
  assert.equal(resumed.status, "done");
  assert.equal(runtime.submitted.some(({ tool }) => tool === "craft_item"), false);
  assert.match(resumed.status === "done" ? resumed.detail : "", /no claim sign yet:/u);
});

/** A fresh house whose first step lacks only its sign (the bill of a small medieval house and `extra` are carried): the step the refusal tells the model to repeat, parsed. */
async function repeatOfSignless(step: Step, context: SkillContext, runtime: FakeRuntime, extra: readonly { name: string; count: number }[] = []): Promise<Extract<Step, { skill: "build" }>> {
  runtime.snapshot = { ...runtime.snapshot, inventory: [...SMALL_MEDIEVAL_HOUSE, ...extra] };
  runtime.itemFamilies = { sign: ["oak_sign"] };
  runtime.recipes = SIGN_RECIPES;
  const refused = await runStep(step, context);
  assert.equal(refused.status, "failed");
  const detail = refused.status === "failed" ? refused.detail : "";
  assert.match(detail, /^missing 1 oak_sign /u);
  const parsed = stepSchema.parse(JSON.parse(/, then (\{"skill":"build".*\}) again/u.exec(detail)?.[1] ?? "null"));
  assert.equal(parsed.skill, "build");
  return parsed as Extract<Step, { skill: "build" }>;
}

/** The repeat run with its sign carried: the claim sign's line 1 and the remembered house's owner. */
async function ownerAfterRepeat(repeat: Step, context: SkillContext, runtime: FakeRuntime, places: readonly KnownPlace[]) {
  runtime.snapshot = { ...runtime.snapshot, inventory: [...SMALL_MEDIEVAL_HOUSE, { name: "oak_sign", count: 1 }] };
  const result = await runStep(repeat, context);
  assert.equal(result.status, "done", JSON.stringify(result));
  return { line1: (runtime.submitted.find(({ tool }) => tool === "place_sign")?.input.lines as string[] | undefined)?.[0], owner: places[0]?.house?.owner };
}

test("an own house ordered by a player keeps its owner when the missing-items hint is repeated", async () => {
  const { runtime, context, places } = setup();
  const ordered = { ...context, requester: "Tester" };
  const repeat = await repeatOfSignless({ ...STEP, own: true }, ordered, runtime);
  assert.equal(repeat.own, true);
  assert.deepEqual(await ownerAfterRepeat(repeat, ordered, runtime, places), { line1: "Ayla", owner: "Ayla" });
});

test("a house started for the bot's own goal keeps its owner when the hint is repeated inside an order", async () => {
  const { runtime, context, places } = setup();
  const repeat = await repeatOfSignless(STEP, { ...context, requester: undefined }, runtime);
  assert.equal(repeat.own, true);
  assert.deepEqual(await ownerAfterRepeat(repeat, { ...context, requester: "Tester" }, runtime, places), { line1: "Ayla", owner: "Ayla" });
});

test("a fresh house's hint keeps the step's materials (and an ordered house's names no own)", async () => {
  const { runtime, context } = setup();
  // The two wall blocks beside the door are in the first stage.
  const repeat = await repeatOfSignless({ ...STEP, materials: { wall: "dirt" } }, { ...context, requester: "Tester" }, runtime, [{ name: "dirt", count: 2 }]);
  assert.deepEqual(repeat.materials, { wall: "dirt" });
  assert.equal("own" in repeat, false, "an ordered house is the asker's: own false is not printed");
  assert.equal(repeat.for, "Tester", "the asker is named instead");
});

for (const requester of [undefined, "Tester"]) test(`an ordered house stays its player's when the hint is repeated ${requester === undefined ? "with no order running" : "inside the order"} (plan sign-claims-a5 T21)`, async () => {
  const { runtime, context, places } = setup();
  const repeat = await repeatOfSignless(STEP, { ...context, requester: "Tester" }, runtime);
  assert.deepEqual(await ownerAfterRepeat(repeat, { ...context, requester }, runtime, places), { line1: "Tester", owner: "Tester" });
});

test("a step's \"for\" names the owner over a running order's requester", async () => {
  const { runtime, context, places } = setup();
  const step = stepSchema.parse({ ...STEP, for: "Bob" });
  assert.deepEqual(await ownerAfterRepeat(step, { ...context, requester: "Alex" }, runtime, places), { line1: "Bob", owner: "Bob" });
});

test("a \"for\" naming the bot herself, in any letter case, is her own house, and its hint says own, not for", async () => {
  for (const self of ["Ayla", "ayla"]) {
    const { runtime, context, places } = setup();
    const result = await runStep({ ...STEP, for: self }, { ...context, requester: "Tester" });
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.equal((runtime.submitted.find(({ tool }) => tool === "place_sign")?.input.lines as string[] | undefined)?.[0], "Ayla", self);
    assert.deepEqual([places[0]?.own, places[0]?.house?.owner], [true, "Ayla"], self);
  }
  const fresh = setup();
  const repeat = await repeatOfSignless({ ...STEP, for: "Ayla" }, { ...fresh.context, requester: "Tester" }, fresh.runtime);
  assert.equal(repeat.own, true);
  assert.equal("for" in repeat, false);
});

test("a resumed house's hint names neither own nor materials", async () => {
  const { runtime, context, building } = setup();
  runtime.snapshot = { ...runtime.snapshot, inventory: [] };
  building.unfinished = { kind: "small medieval house", template: "medieval-small", site: SITE, part: 0, prepared: true, owner: "Ayla", dimension: "minecraft:overworld", materials: { wall: "dirt" } };
  const result = await runStep(STEP, context);
  assert.equal(result.status, "failed");
  assert.equal(/, then (\{"skill":"build".*\}) again/u.exec(result.status === "failed" ? result.detail : "")?.[1], '{"skill":"build","template":"medieval-small","x":0,"y":64,"z":2}');
});

/** Every construction and audit request must protect cells outside the blueprint itself. */
function assertKept(runtime: FakeRuntime, cells: readonly Position[], from = 0) {
  const calls = runtime.submitted.slice(from).filter(({ tool }) => tool === "build_structure");
  assert.ok(calls.length > 2);
  for (const call of calls) for (const cell of cells) assert.ok((call.input.keep as Position[] | undefined)?.some((kept) => kept.x === cell.x && kept.y === cell.y && kept.z === cell.z), JSON.stringify({ cell, call }));
}

for (const attach of ["ground", "wall"] as const) test(`improve_house keeps the ${attach} claim cells`, async () => {
  const { runtime, context, places } = setup();
  const claim = { position: SPOT.position, facing: "north", attach, placed: true } as const;
  const place: KnownPlace = { name: "my house", detail: "door 0 64 2", own: true, house: { size: "small", style: "medieval", ...SITE, materials: { wall: "dirt" }, owner: "Ayla", dimension: "minecraft:overworld", claim } };
  runtime.world.set("1,64,2", "dirt");
  const result = await runStep({ skill: "improve_house" }, { ...context, ownHouse: () => place });
  if (attach === "wall") {
    assert.equal(result.status, "failed");
    assert.match(result.status === "failed" ? result.detail : "", /claim sign.*support/iu);
    assert.equal(runtime.submitted.some(({ tool }) => tool === "build_structure"), false);
    assert.equal(places.length, 0, "the wall stays temporary");
    return;
  }
  assert.equal(result.status, "done");
  assertKept(runtime, [SPOT.position, SPOT.support]);
  assert.deepEqual(places[0]?.house?.claim, claim);
});

test("an older note without owner/dimension: no claim fields invented", async () => {
  const { runtime, context, building, places } = setup();
  building.unfinished = { kind: "small medieval house", site: SITE, part: 0, prepared: true };
  assert.equal((await runStep(STEP, context)).status, "done");
  assert.equal(runtime.signReads.length, 0);
  assert.equal(runtime.submitted.some(({ tool }) => tool === "place_sign"), false);
  for (const field of ["owner", "dimension", "claim"]) assert.equal(field in places[0]!.house!, false);
});

// Found by building each shipped template on the fake runtime (merge of main into level 6, Task 8): the sign of these four
// stands on a cell of the house itself (a porch or terrace floor in front of the door). Placed before part 1, as every
// claim was, it kept the ground under it, and the part that builds that cell was refused on every send.
for (const id of ["hanok", "log-cabin", "pagoda-house", "saltbox"]) test(`the ${id}'s sign stands on a cell of the house: it is placed once that cell stands, and the house is built to its end`, async () => {
  const runtime = new FakeRuntime();
  const plan = planTemplate(TEMPLATES.get(id)!, SITE);
  const { support } = plan.sign!;
  assert.ok(plan.cells.some((cell) => cell.x === support.x && cell.y === support.y && cell.z === support.z), "precondition: the sign's support is a cell of the plan");
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [...plan.bill.map(({ item, count }) => ({ name: item, count })), { name: "oak_sign", count: 1 }, { name: "dirt", count: 64 }], policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: ["dirt"] } };
  runtime.walkOnNavigate = true;
  runtime.placesBuiltBlocks();
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  const context = contextFor(runtime, { self: "Ayla", building, body: new Body(runtime, () => {}, INSTANT_TYPING), signLines: async () => ["Welcome"] });
  const result = await runStep(stepSchema.parse({ skill: "build", template: id, own: true }), context);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /claim sign placed: Ayla.*the build is complete/u);
  const supportBuilt = runtime.submitted.findIndex(({ tool, input }) => tool === "build_structure" && (input.blocks as { x: number; y: number; z: number; block_name: string }[]).some((block) => block.x === support.x && block.y === support.y && block.z === support.z && block.block_name !== "air"));
  const claim = runtime.submitted.findIndex(({ tool }) => tool === "place_sign");
  assert.ok(supportBuilt >= 0 && claim > supportBuilt, `the sign (call ${claim}) comes after the part that builds its support (call ${supportBuilt})`);
  assert.equal(buildsBeforeSign(runtime), plan.stages[0]!.last + 1, "after stage 1's calls, before stage 2's");
  assertKept(runtime, [plan.sign!.position, support], claim + 1);
  assert.equal(runtime.submitted.filter(({ tool }) => tool === "place_sign").length, 1);
  assert.equal(building.unfinished, null);
});

/** A hanok, whose sign stands on a porch cell of its own floor, and what a bot needs to build it in one step. */
const HANOK = planTemplate(TEMPLATES.get("hanok")!, SITE);
const HANOK_STEP = stepSchema.parse({ skill: "build", template: "hanok", own: true });
/** The build calls of the hanok's first stage: the sign's support is one of its cells. */
const FIRST_STAGE_CALLS = HANOK.stages[0]!.last + 1;
/** The sign and the blocks of the hanok's first stage alone, with dirt to stand on. */
const FIRST_STAGE_STOCK = [...billOfMaterials(stageCells(HANOK, HANOK.stages[0]!)).map(({ item, count }) => ({ name: item, count })), { name: "oak_sign", count: 1 }, { name: "dirt", count: 64 }];

/** A bot by the hanok's site with `inventory` (default: all it takes); what it builds and the signs it places stand in the world. */
function porchHouse(inventory: readonly { name: string; count: number }[] = [...HANOK.bill.map(({ item, count }) => ({ name: item, count })), { name: "oak_sign", count: 1 }, { name: "dirt", count: 64 }]) {
  const base = setup();
  const { runtime } = base;
  runtime.snapshot = { ...runtime.snapshot, inventory, policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: ["dirt"] } };
  runtime.walkOnNavigate = true;
  runtime.placesBuiltBlocks();
  runtime.placesSigns();
  return { ...base, context: { ...base.context, templates: TEMPLATES } };
}

const toolsOf = (runtime: FakeRuntime): string[] => runtime.submitted.map(({ tool }) => tool);
/** How many build calls were sent before the first `place_sign`. */
const buildsBeforeSign = (runtime: FakeRuntime): number => toolsOf(runtime).slice(0, toolsOf(runtime).indexOf("place_sign")).filter((tool) => tool === "build_structure").length;
const detailOf = (result: SkillResult): string => ("detail" in result ? result.detail ?? "" : "");

/** `then` run after the hanok's `call`th build call has settled (its blocks stand). */
function afterBuildCall(runtime: FakeRuntime, call: number, then: () => void): void {
  const place = runtime.succeedEffects.build_structure!;
  let calls = 0;
  runtime.succeedEffects.build_structure = (input) => {
    place(input);
    calls += 1;
    if (calls === call) then();
  };
}

test("a cancel while the sign goes up stops the step with the floor noted, and the next build places the sign before any part", async () => {
  const { runtime, context, building, controller } = porchHouse();
  runtime.failNext.place_sign = { error: "[CANCELLED] The action was cancelled.", effect: () => controller.abort() };
  assert.equal((await runStep(HANOK_STEP, context)).status, "stopped");
  assert.equal(building.unfinished?.part, FIRST_STAGE_CALLS);
  assert.equal(building.unfinished?.dimension, "minecraft:overworld");
  runtime.submitted.length = 0;
  const next = await runStep(HANOK_STEP, { ...context, signal: new AbortController().signal });
  assert.equal(next.status, "done", detailOf(next));
  assert.equal(buildsBeforeSign(runtime), 0, "the floor stands: the sign first");
  assert.ok(toolsOf(runtime).includes("place_sign"));
});

test("a sign that cannot be placed stops nothing: each later stage tries again, and the result says there is none yet", async () => {
  const { runtime, context } = porchHouse();
  runtime.failures.place_sign = "[PLACE_SIGN_NO_EDITOR] Inspect the sign.";
  const result = await runStep(HANOK_STEP, context);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(toolsOf(runtime).filter((tool) => tool === "place_sign").length, HANOK.stages.length + 1, "after each stage, and once at the end");
  assert.equal(buildsBeforeSign(runtime), FIRST_STAGE_CALLS);
  assert.match(detailOf(result), /; no claim sign yet: /u);
});

test("a bot away from the door walks back to place the sign, keeping the bill, and goes on to the next stage's own stop", async () => {
  const { runtime, context, building } = porchHouse(FIRST_STAGE_STOCK);
  afterBuildCall(runtime, FIRST_STAGE_CALLS, () => { runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: -5.5 } }; });
  const result = await runStep(HANOK_STEP, context);
  assert.equal(result.status === "done" && result.goesOn, "stage 1", detailOf(result));
  // the refused stage leaves the sign standing and the claim noted
  assert.equal(toolsOf(runtime).filter((tool) => tool === "place_sign").length, 1);
  assert.equal(building.unfinished?.claim?.placed, true);
  const walk = toolsOf(runtime).indexOf("navigate");
  assert.ok(walk >= 0 && walk < toolsOf(runtime).indexOf("place_sign"), JSON.stringify(toolsOf(runtime)));
  const stand = builderStand(HANOK.site);
  assert.deepEqual(runtime.submitted[walk]!.input, { x: stand.x, y: stand.y, z: stand.z, range: 1, keep_items: HANOK.bill.map(({ item }) => item) });
  // the next action from there: the same step stops at stage 2 for its blocks, as any resume does
  const next = await runStep(HANOK_STEP, context);
  assert.equal(next.status, "failed", detailOf(next));
  assert.match(detailOf(next), /^missing .* for stage 2 of 3 /u);
});

test("a claim stopped by anything but a cancel leaves it waiting: the build goes on and the next stage places the sign", async () => {
  const { runtime, context } = porchHouse();
  // While the sign's lines are chosen the bot is pushed away from the door: that claim is stopped, the build is not cancelled.
  let chosen = 0;
  const signLines = async () => {
    chosen += 1;
    if (chosen === 1) runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: -5.5 } };
    return ["Welcome"];
  };
  const result = await runStep(HANOK_STEP, { ...context, signLines });
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(toolsOf(runtime).filter((tool) => tool === "place_sign").length, 1);
  assert.match(detailOf(result), /claim sign placed: Ayla.*the build is complete/u);
});

test("a cancel during the walk back to the sign stops the step with the floor noted", async () => {
  const { runtime, context, building, controller } = porchHouse();
  afterBuildCall(runtime, FIRST_STAGE_CALLS, () => { runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: -5.5 } }; });
  runtime.failNext.navigate = { error: "[CANCELLED] The action was cancelled.", effect: () => controller.abort() };
  assert.equal((await runStep(HANOK_STEP, context)).status, "stopped");
  assert.equal(building.unfinished?.part, FIRST_STAGE_CALLS);
  assert.equal(toolsOf(runtime).includes("place_sign"), false);
});

/** `template`'s plan at the site and what a bot needs to build it, with a sign when `signed`. */
function stockFor(template: string, signed: boolean) {
  const plan = planTemplate(TEMPLATES.get(template)!, SITE);
  const inventory = [...plan.bill.map(({ item, count }) => ({ name: item, count })), { name: "dirt", count: 64 }, ...(signed ? [{ name: "oak_sign", count: 1 }] : [])];
  return { plan, inventory };
}

for (const front of [["Ayla", "", "", ""], EMPTY] as const) test(`a walk back that fails keeps the cells of ${front[0] === "" ? "a blank" : "the owner's standing"} sign out of every part`, async () => {
  const { plan, inventory } = stockFor("saltbox", false);
  const { position, support, facing } = plan.sign!;
  const { max } = houseBox(plan.batches.flat());
  const { runtime, context, building } = porchHouse(inventory);
  runtime.snapshot = { ...runtime.snapshot, position: { x: max.x + 0.5, y: 64, z: max.z + 0.5 } };
  runtime.failures.navigate = "[NAVIGATION_STOPPED] Pathfinder stopped: no path.";
  runtime.world.set(`${support.x},${support.y},${support.z}`, "oak_planks");
  runtime.signs = [{ position, block: "oak_sign", known: true, front: [...front], back: EMPTY }];
  building.unfinished = { kind: plan.template.kind, template: "saltbox", site: SITE, part: plan.stages[1]!.first, prepared: true, owner: "Ayla", dimension: "minecraft:overworld", claim: { position, facing, attach: "ground", placed: true } };
  const result = await runStep(stepSchema.parse({ skill: "build", template: "saltbox" }), context);
  assert.equal(result.status, "done", detailOf(result));
  assertKept(runtime, [position, support]);
  assert.match(detailOf(result), front[0] === "" ? /; no claim sign yet: blank; /u : /; claim sign placed: Ayla; .*the build is complete/u);
});

test("the walk back to the sign between stages keeps the blocks the later stages stand on", async () => {
  const { plan, inventory } = stockFor("saltbox", true);
  const { runtime, context } = porchHouse(inventory);
  afterBuildCall(runtime, plan.stages[0]!.last + 1, () => { runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: -5.5 } }; });
  await runStep(stepSchema.parse({ skill: "build", template: "saltbox", own: true }), context);
  assert.deepEqual(runtime.submitted.find(({ tool }) => tool === "navigate")?.input.reserve_items, [{ item: "dirt", count: 11 }]);
});

test("no walk back for a sign the bot cannot place", async () => {
  const { plan, inventory } = stockFor("medieval-small", false);
  const { runtime, context } = porchHouse(inventory);
  for (const stage of plan.stages) afterBuildCall(runtime, stage.last + 1, () => { runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: -7.5 } }; });
  const result = await runStep(stepSchema.parse({ skill: "build", template: "medieval-small", own: true }), context);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(toolsOf(runtime).includes("navigate"), false, JSON.stringify(toolsOf(runtime)));
  assert.match(detailOf(result), /; no claim sign yet: no_sign; /u);
});

test("a claim cell held by a block, with no sign standing, is tried again after the next stage", async () => {
  const { runtime, context } = porchHouse();
  const { position } = HANOK.sign!;
  const cell = `${position.x},${position.y},${position.z}`;
  afterBuildCall(runtime, FIRST_STAGE_CALLS, () => { runtime.world.set(cell, "dirt"); });
  afterBuildCall(runtime, FIRST_STAGE_CALLS + 1, () => { runtime.world.delete(cell); });
  await runStep(HANOK_STEP, context);
  assert.equal(buildsBeforeSign(runtime), HANOK.stages[1]!.last + 1, "after stage 2");
});

test("a status read that fails before the last claim try keeps the finished house's result", async () => {
  const { runtime, context } = porchHouse();
  runtime.failures.place_sign = "[PLACE_SIGN_NO_EDITOR] Inspect the sign.";
  let checked = false;
  // every part built and checked: the claim's next status read is the last try's
  afterBuildCall(runtime, 2 * HANOK.batches.length, () => { checked = true; });
  const status = runtime.status.bind(runtime);
  let failed = 0;
  runtime.status = async () => {
    if (checked && new Error().stack?.includes("claimFromAfar") === true) {
      failed += 1;
      throw new Error("status timed out");
    }
    return status();
  };
  assert.equal((await runStep(HANOK_STEP, context)).status, "done");
  assert.equal(failed, 1, "the last try read the status");
});

for (const end of ["cancel", "stopped"] as const) test(`the last try at the claim, after the final check: ${end === "cancel" ? "a cancel ends the step" : "stopped without a cancel, the house is done"}`, async () => {
  const { runtime, context, building, controller } = porchHouse();
  runtime.failures.place_sign = "[PLACE_SIGN_NO_EDITOR] Inspect the sign.";
  let asked = 0;
  // the lines are chosen once after each of the three stages, then by the last try
  const signLines = async () => {
    asked += 1;
    if (asked === HANOK.stages.length + 1) {
      if (end === "cancel") controller.abort();
      else runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: -5.5 } };
    }
    return ["Welcome"];
  };
  const result = await runStep(HANOK_STEP, { ...context, signLines });
  if (end === "cancel") {
    assert.equal(result.status, "stopped");
    assert.equal(building.unfinished?.part, HANOK.batches.length - 1);
  } else {
    assert.equal(result.status, "done", detailOf(result));
    assert.match(detailOf(result), /; no claim sign yet: stopped; /u);
  }
});

test("a cancel during the walk back of the last try stops the step", async () => {
  const { runtime, context, controller } = porchHouse();
  runtime.failures.place_sign = "[PLACE_SIGN_NO_EDITOR] Inspect the sign.";
  afterBuildCall(runtime, 2 * HANOK.batches.length, () => {
    runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: -5.5 } };
    runtime.failNext.navigate = { error: "[CANCELLED] The action was cancelled.", effect: () => controller.abort() };
  });
  assert.equal((await runStep(HANOK_STEP, context)).status, "stopped");
});

test("a cancel during the door's read at a resumed site stops before anything is sent", async () => {
  const { runtime, context, building, controller } = porchHouse();
  building.unfinished = { kind: HANOK.template.kind, template: "hanok", site: SITE, part: HANOK.stages[1]!.first, prepared: true, owner: "Ayla", dimension: "minecraft:overworld" };
  const read = runtime.blocksIn.bind(runtime);
  runtime.blocksIn = async (min, max) => { if (new Error().stack?.includes("resumeStage") === true) controller.abort(); return read(min, max); };
  assert.equal((await runStep(stepSchema.parse({ skill: "build", template: "hanok" }), context)).status, "stopped");
  assert.deepEqual(runtime.submitted, []);
});

test("a walk back that fails leaves the claim waiting; with none ever placed the result says so", async () => {
  const { runtime, context, building } = porchHouse();
  afterBuildCall(runtime, FIRST_STAGE_CALLS, () => {
    runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: -5.5 } };
    runtime.failures.navigate = "[NAVIGATION_STOPPED] Pathfinder stopped: no path.";
  });
  const result = await runStep(HANOK_STEP, context);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(toolsOf(runtime).includes("place_sign"), false);
  assert.match(detailOf(result), /; no claim sign yet: failed; The sign could not be tried at the end of the build/u);
  assert.doesNotMatch(detailOf(result), /the build is complete/u);
  assert.equal(building.unfinished, null);
});

test("a noted claim whose sign and support are both gone waits again: the support is built first, then the sign", async () => {
  const { runtime, context, building } = porchHouse();
  const { support, position, facing } = HANOK.sign!;
  for (const cell of HANOK.batches.flat()) runtime.world.set(`${cell.x},${cell.y},${cell.z}`, cell.block);
  runtime.world.delete(`${support.x},${support.y},${support.z}`);
  const claim = { position, facing, attach: "ground", placed: true } as const;
  building.unfinished = { kind: HANOK.template.kind, template: "hanok", site: SITE, part: HANOK.stages[1]!.first, prepared: true, owner: "Ayla", dimension: "minecraft:overworld", claim };
  const result = await runStep(HANOK_STEP, context);
  assert.equal(result.status, "done", detailOf(result));
  const supportBuilt = runtime.submitted.findIndex(({ tool, input }) => tool === "build_structure" && (input.blocks as { x: number; y: number; z: number; block_name: string }[]).some((block) => block.x === support.x && block.y === support.y && block.z === support.z));
  assert.ok(supportBuilt >= 0 && toolsOf(runtime).indexOf("place_sign") > supportBuilt, JSON.stringify(toolsOf(runtime)));
  assert.match(detailOf(result), /claim sign placed: Ayla/u);
});
