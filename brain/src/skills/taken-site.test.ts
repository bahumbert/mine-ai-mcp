// A build at a spot that already holds a house is refused before anything is dug or built there (plan 2026-12-28-fix-shared-homes Task 2).
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { DIG_ROLE } from "../building/blueprint.ts";
import { planTemplate, siteAt, type HousePlan, type Site } from "../building/plan.ts";
import { TEMPLATES, templateFor, type Template } from "../building/templates.ts";
import { BodyDown, type Position } from "../runtime-client.ts";
import { LandSurvey } from "../land/survey.ts";
import { runStep, type SkillContext, type UnfinishedHouse } from "../skills.ts";
import type { FakeRuntime } from "../testing.ts";
import { takenSiteRefusal, TAKEN_HEAD } from "./taken-site.ts";
import { builds, contextFor } from "./skill-fixtures.test.ts";
import { agent, AT_DOOR, DOOR, site } from "./small-home-fixtures.test.ts";
import { detailOf } from "./unfinished-note-fixtures.test.ts";

const starters = [...TEMPLATES.values()].filter((template) => template.starter === true);
const starter = templateFor("small-home-europe")!;
/** The kind the starter is named by in its texts. */
const KIND = starter.kind;
const SPOT = "x=0 y=64 z=2";
const STANDING = `${TAKEN_HEAD}${SPOT}`;
const KEY = (cell: Position) => `${cell.x},${cell.y},${cell.z}`;

/** The plan of `template` at `door` facing `facing`, as a build places it. */
const planAt = (template: Template, door: Position = DOOR, facing: Site["facing"] = "north"): HousePlan => planTemplate(template, siteAt(door, null, facing));

/** Fills the walls at the door's two heights of `template`'s plan with cobblestone: a house stands there. */
function standWalls(runtime: FakeRuntime, template: Template, door: Position = DOOR): void {
  const plan = planAt(template, door);
  for (const cell of plan.cells) {
    if ((cell.y === door.y || cell.y === door.y + 1) && cell.role !== DIG_ROLE) runtime.world.set(KEY(cell), "cobblestone");
  }
}

/** The build step of `raw`, narrowed from the step union (a throw when it is no build). */
function buildStep(raw: unknown): Extract<ReturnType<typeof stepSchema.parse>, { skill: "build" }> {
  const step = stepSchema.parse(raw);
  if (step.skill !== "build") throw new Error(`not a build step: ${step.skill}`);
  return step;
}

/** A note of the starter's unfinished house at {@link DOOR}, `part` parts standing, its site prepared or not. */
const unfinishedStarter = (part: number, prepared: boolean): UnfinishedHouse => ({
  kind: KIND, template: starter.id, family: starter.family, site: { door: DOOR, facing: "north" }, part, prepared,
  stage: 0, stages: planAt(starter).stages.length, stageName: planAt(starter).stages[0]!.name,
});

test("walls standing at the step's spot: refused with the exact text, nothing dug or built, no region or note left", async () => {
  const runtime = site([{ name: "dirt", count: 25 }]);
  standWalls(runtime, starter);
  const { context } = agent(runtime);
  const result = await runStep(AT_DOOR, context);
  assert.equal(result.status, "failed", detailOf(result));
  assert.equal(detailOf(result), `a house already stands at ${SPOT}: nothing was dug or built there; build somewhere else`);
  assert.equal(builds(runtime).length, 0, "no block is placed");
  // The home plot is reserved before the site is read and given back after: only digging and collecting count here.
  assert.deepEqual(runtime.submitted.filter((call) => !["navigate", "protect_region", "unprotect_region", "note_save"].includes(call.tool)).map((call) => call.tool), [], "nothing is dug or collected either");
  assert.equal(runtime.areas.length, 0, "the home plot and the house box are given back");
  assert.equal(context.building?.unfinished ?? null, null, "no note of a house that is not built");
});

test("the next best known spot is named, and a build at the spot the text names is done", async () => {
  const runtime = site([{ name: "dirt", count: 25 }]);
  standWalls(runtime, starter);
  // One survey row: chunk 0,0 with its ground at y 64 on flat ground, the door at x 8 z 5 (`siteFromRow`).
  runtime.queryBotData = async (sql) => (sql.includes("ORDER BY") ? [[0, 0, 64, 0, 0, 0, 5, 6]] : []);
  const { context } = agent(runtime);
  const refused = await runStep(AT_DOOR, context);
  assert.equal(refused.status, "failed", detailOf(refused));
  const named = /the next best known spot: (\{.*\}) builds it there$/u.exec(detailOf(refused))?.[1];
  assert.ok(named, detailOf(refused));
  assert.equal(JSON.parse(named).skill, "build");
  assert.deepEqual([JSON.parse(named).x, JSON.parse(named).y, JSON.parse(named).z], [8, 64, 5]);
  runtime.world.set("8,63,5", "grass_block");
  runtime.queryBotData = async () => [];
  const built = await runStep(stepSchema.parse(JSON.parse(named)), context);
  assert.equal(built.status, "done", detailOf(built));
});

const movePending = (partnerOnline: boolean): SkillContext["villageMove"] =>
  ({ pendingMove: () => ({ partner: "Theo", door: null, partnerOnline }), moveDone: () => undefined }) as unknown as SkillContext["villageMove"];
const PLACE_WORDS = `${STANDING}: nothing was dug or built there; try another "beside" or "side"`;

for (const [name, placed, extra] of [
  ["a step with a side", { side: "north" }, {}],
  ["a move to a partner online", {}, { villageMove: movePending(true) }],
] as const) {
  test(`a taken site of ${name} names "beside" or "side" and no far spot`, async () => {
    const runtime = site([{ name: "dirt", count: 25 }]);
    standWalls(runtime, starter);
    runtime.queryBotData = async (sql) => (sql.includes("ORDER BY") ? [[0, 0, 64, 0, 0, 0, 5, 6]] : []);
    const { context } = agent(runtime);
    const step = buildStep({ ...AT_DOOR, ...placed });
    const hooks = { giveBack: async () => undefined, giveUp: () => undefined };
    const refused = await takenSiteRefusal({ ...context, ...extra }, { plan: planAt(starter), step, own: true, resumed: null }, hooks);
    assert.equal(refused?.status === "failed" && refused.detail, PLACE_WORDS);
  });
}

test("a taken site with a move to a partner away still names the next best known spot", async () => {
  const runtime = site([{ name: "dirt", count: 25 }]);
  standWalls(runtime, starter);
  runtime.queryBotData = async (sql) => (sql.includes("ORDER BY") ? [[0, 0, 64, 0, 0, 0, 5, 6]] : []);
  const { context } = agent(runtime);
  const hooks = { giveBack: async () => undefined, giveUp: () => undefined };
  const refused = await takenSiteRefusal({ ...context, villageMove: movePending(false) }, { plan: planAt(starter), step: buildStep(AT_DOOR), own: true, resumed: null }, hooks);
  assert.match((refused?.status === "failed" && refused.detail) || "", /the next best known spot: \{.*\} builds it there$/u);
});

test("walls that come into the world on the walk to the spot: the same refusal, after the walk", async () => {
  const runtime = site([{ name: "dirt", count: 25 }]);
  runtime.succeedEffects.navigate = () => standWalls(runtime, starter);
  const { context } = agent(runtime);
  const result = await runStep(AT_DOOR, context);
  assert.equal(result.status, "failed", detailOf(result));
  assert.equal(detailOf(result), `a house already stands at ${SPOT}: nothing was dug or built there; build somewhere else`);
  assert.equal(builds(runtime).length, 0);
  assert.equal(runtime.areas.length, 0);
});

test("a resumed house not yet levelled, with another house standing there: refused in the resumed form, the note gone", async () => {
  const runtime = site([{ name: "dirt", count: 25 }]);
  standWalls(runtime, starter);
  const { context } = agent(runtime);
  context.building!.unfinished = unfinishedStarter(0, false);
  const result = await runStep(AT_DOOR, context);
  assert.equal(result.status, "failed", detailOf(result));
  assert.equal(detailOf(result), `${STANDING}: your unfinished ${KIND} there is given up, nothing was dug or built; build somewhere else`);
  assert.equal(context.building!.unfinished, null);
  assert.equal(builds(runtime).length, 0);
});

test("a resumed house levelled with no part built (part 0) and another house standing there: refused the same way", async () => {
  const runtime = site([{ name: "dirt", count: 25 }]);
  standWalls(runtime, starter);
  const { context } = agent(runtime);
  context.building!.unfinished = unfinishedStarter(0, true);
  const result = await runStep(AT_DOOR, context);
  assert.equal(result.status, "failed", detailOf(result));
  assert.equal(detailOf(result), `${STANDING}: your unfinished ${KIND} there is given up, nothing was dug or built; build somewhere else`);
  assert.equal(context.building!.unfinished, null);
});

test("a resumed house of no starter, not levelled yet, with a house standing there: refused in the resumed form, no next spot named though one is known", async () => {
  const medium = templateFor("rustic-medium")!;
  const runtime = site([{ name: "dirt", count: 300 }, { name: "cobblestone", count: 200 }, { name: "oak_planks", count: 200 }, { name: "oak_door", count: 2 }]);
  standWalls(runtime, medium);
  // A known spot is offered (chunk 0,0, the door at x 8 z 5): a non-starter must still not name it.
  runtime.queryBotData = async (sql) => (sql.includes("ORDER BY") ? [[0, 0, 64, 0, 0, 0, 5, 6]] : []);
  const { context } = agent(runtime);
  const mediumPlan = planAt(medium);
  context.building!.unfinished = { kind: medium.kind, template: medium.id, family: medium.family, site: { door: DOOR, facing: "north" }, part: 0, prepared: false, stage: 0, stages: mediumPlan.stages.length, stageName: mediumPlan.stages[0]!.name };
  const result = await runStep(stepSchema.parse({ skill: "build", structure: "house", template: "rustic-medium", own: true, x: 0, y: 64, z: 2 }), context);
  assert.equal(detailOf(result), `${STANDING}: your unfinished ${medium.kind} there is given up, nothing was dug or built; build somewhere else`);
  assert.equal(context.building!.unfinished, null);
});

test("a resumed house with parts standing on its own walls (part 2, levelled) is resumed as before, not refused", async () => {
  const runtime = site([{ name: "dirt", count: 25 }]);
  standWalls(runtime, starter);
  const { context } = agent(runtime);
  context.building!.unfinished = unfinishedStarter(2, true);
  const result = await runStep(AT_DOOR, context);
  assert.ok(!(result.status === "failed" && detailOf(result).startsWith(TAKEN_HEAD)), detailOf(result));
});

test("batch 0 of every starter's plan holds no wall cell at the door's two heights but the door (why a part-0 resume is safe)", () => {
  for (const template of starters) {
    const plan = planAt(template);
    const first = new Set(plan.batches[0]!.map(KEY));
    const walls = plan.cells.filter((cell) => first.has(KEY(cell)) && (cell.y === DOOR.y || cell.y === DOOR.y + 1) && cell.role !== DIG_ROLE && cell.role !== "door");
    assert.deepEqual(walls.map(KEY), [], `${template.id}: batch 0 holds a wall`);
  }
});

test("a build for another player with a house standing there is not refused for it", async () => {
  const runtime = site([{ name: "dirt", count: 25 }]);
  standWalls(runtime, starter);
  const { context } = agent(runtime);
  const result = await runStep(stepSchema.parse({ skill: "build", structure: "house", template: "small-home-europe", for: "Tom", x: 0, y: 64, z: 2 }), context);
  assert.ok(!(result.status === "failed" && detailOf(result).startsWith(TAKEN_HEAD)), detailOf(result));
});

test("takenSiteRefusal: null with no read for a wall of another player, a non-house, or the door of a house of hers", async () => {
  const runtime = site([{ name: "dirt", count: 25 }]);
  standWalls(runtime, starter);
  let reads = 0;
  const blocksIn = runtime.blocksIn.bind(runtime);
  runtime.blocksIn = async (min, max) => { reads += 1; return blocksIn(min, max); };
  const hooks = { giveBack: async () => undefined, giveUp: () => undefined };
  const step = buildStep(AT_DOOR);
  const plan = planAt(starter);
  const other = contextFor(runtime, { style: "medieval", self: "Ayla" });
  assert.equal(await takenSiteRefusal(other, { plan, step, own: false, resumed: null }, hooks), null);
  const notHouse = [...TEMPLATES.values()].find((template) => template.structure !== "house")!;
  assert.equal(await takenSiteRefusal(other, { plan: planAt(notHouse), step, own: true, resumed: null }, hooks), null);
  // A levelled non-starter with its parts to come is resumed, not read: the rule's `&& starter` half.
  const medium = templateFor("rustic-medium")!;
  const mediumPlan = planAt(medium);
  const levelled: UnfinishedHouse = { kind: medium.kind, template: medium.id, family: medium.family, site: { door: DOOR, facing: "north" }, part: 0, prepared: true, stage: 0, stages: mediumPlan.stages.length, stageName: mediumPlan.stages[0]!.name };
  assert.equal(await takenSiteRefusal(other, { plan: mediumPlan, step, own: true, resumed: levelled }, hooks), null);
  // The door of a house of hers is no spot to refuse: her own house at that door is the one she keeps.
  const { memory, context: wired } = agent(runtime);
  memory.learnPlace({ name: "the small house you built", detail: "", own: true, house: { template: starter.id, family: starter.family, door: DOOR, facing: "north", materials: {}, dimension: "overworld" } });
  assert.equal(await takenSiteRefusal(wired, { plan, step, own: true, resumed: null }, hooks), null);
  assert.equal(reads, 0, "no read of the spot in those three cases");
});

test("cancelled during the read: stopped, given back and not given up, so the note is kept and no region is left", async () => {
  const runtime = site([{ name: "dirt", count: 25 }]);
  standWalls(runtime, starter);
  // The cancel comes from the read of the walls itself: the earlier reads of the build are not this one.
  const controller = new AbortController();
  const blocksIn = runtime.blocksIn.bind(runtime);
  runtime.blocksIn = async (min, max) => { controller.abort(); return blocksIn(min, max); };
  const calls: string[] = [];
  const hooks = { giveBack: async () => { calls.push("giveBack"); }, giveUp: () => { calls.push("giveUp"); } };
  const context = contextFor(runtime, { signal: controller.signal, style: "medieval", self: "Ayla" });
  const result = await takenSiteRefusal(context, { plan: planAt(starter), step: buildStep(AT_DOOR), own: true, resumed: null }, hooks);
  assert.equal(result?.status, "stopped");
  assert.deepEqual(calls, ["giveBack"], "the note is kept (no give up), the held plot is given back");
});

test("a cancel during the read of the walls: stopped, the note kept, no region left, and the next build refuses the kept house", async () => {
  const runtime = site([{ name: "dirt", count: 25 }]);
  standWalls(runtime, starter);
  const controller = new AbortController();
  const blocksIn = runtime.blocksIn.bind(runtime);
  runtime.blocksIn = async (min, max) => { if (min.y === DOOR.y && max.y === DOOR.y + 1) controller.abort(); return blocksIn(min, max); };
  const { context } = agent(runtime, { signal: controller.signal });
  const result = await runStep(AT_DOOR, context);
  assert.equal(result.status, "stopped", detailOf(result));
  assert.equal(runtime.areas.length, 0, "no region left");
  assert.ok(context.building?.unfinished, "the note is kept");
  const next = await runStep(AT_DOOR, { ...context, signal: new AbortController().signal });
  assert.equal(detailOf(next), `${STANDING}: your unfinished ${KIND} there is given up, nothing was dug or built; build somewhere else`);
  assert.equal(context.building!.unfinished, null);
});

test("BodyDown from the next-spot read: rejects, and nothing is held", async () => {
  const runtime = site([{ name: "dirt", count: 25 }]);
  standWalls(runtime, starter);
  runtime.queryBotData = async (sql) => { if (sql.includes("ORDER BY")) throw new BodyDown(null, new Error("body lost")); return []; };
  const { context } = agent(runtime);
  await assert.rejects(runStep(AT_DOOR, context), BodyDown);
  assert.equal(runtime.areas.length, 0, "nothing held");
  // The next action from that state: the body is back, the note given up before the read, so the step is refused afresh.
  runtime.queryBotData = async () => [];
  const next = await runStep(AT_DOOR, context);
  assert.equal(detailOf(next), `${STANDING}: nothing was dug or built there; build somewhere else`);
});

test("a next-spot read that throws: the same refusal, with build somewhere else", async () => {
  const runtime = site([{ name: "dirt", count: 25 }]);
  standWalls(runtime, starter);
  runtime.queryBotData = async (sql) => { if (sql.includes("ORDER BY")) throw new Error("bot data busy"); return []; };
  const { context } = agent(runtime);
  const result = await runStep(AT_DOOR, context);
  assert.equal(result.status, "failed", detailOf(result));
  assert.equal(detailOf(result), `a house already stands at ${SPOT}: nothing was dug or built there; build somewhere else`);
});

test("a rustic-medium step on a standing home: refused with build somewhere else, though a spot is known, and the spot is held for the next offer", async () => {
  const medium = templateFor("rustic-medium")!;
  const runtime = site([{ name: "dirt", count: 300 }, { name: "cobblestone", count: 200 }, { name: "oak_planks", count: 200 }, { name: "oak_door", count: 2 }]);
  standWalls(runtime, medium);
  runtime.queryBotData = async (sql) => (sql.includes("ORDER BY") ? [[0, 0, 64, 0, 0, 0, 5, 6]] : []);
  const survey = new LandSurvey();
  const held: Position[] = [];
  const hold = survey.hold.bind(survey);
  survey.hold = (kind, land, centre, other) => { held.push(centre); hold(kind, land, centre, other); };
  const { context } = agent(runtime, { landSurvey: survey });
  const result = await runStep(stepSchema.parse({ skill: "build", structure: "house", template: "rustic-medium", own: true, x: 0, y: 64, z: 2 }), context);
  assert.equal(result.status, "failed", detailOf(result));
  assert.equal(detailOf(result), `a house already stands at ${SPOT}: nothing was dug or built there; build somewhere else`);
  assert.deepEqual(held, [DOOR], "the spot is held, so the next offer does not name it (mutant: no holdSite)");
});
