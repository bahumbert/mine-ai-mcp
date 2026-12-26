// A resumed house with no door standing starts at the door's stage (spec 2026-12-24-door-first D2): the door is billed and
// hung there, not found missing by the final check.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { billOfMaterials, type MaterialCount } from "../building/blueprint.ts";
import { planTemplate, type HousePlan } from "../building/plan.ts";
import { billFrom, stageCells } from "../building/stage-progress.ts";
import { TEMPLATES } from "../building/templates.ts";
import { runStep, type SkillContext, type SkillResult, type UnfinishedHouse } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { builds, contextFor } from "./skill-fixtures.test.ts";

const SITE = { door: { x: 0, y: 64, z: 2 }, facing: "north" } as const;
const HOUSES = ["hanok", "medieval-small"] as const;

const planOf = (id: string): HousePlan => planTemplate(TEMPLATES.get(id)!, SITE);
const doorOf = (plan: HousePlan): string => plan.cells.find((cell) => cell.role === "door")!.block;
const wholeBill = (plan: HousePlan): { name: string; count: number }[] => billOfMaterials(plan.batches.flat()).map(({ item, count }) => ({ name: item, count }));

/** What the stages after the first take: with the floor standing, a bot carrying only this is short of no standing block. */
const stockAfterFloor = (plan: HousePlan): { name: string; count: number }[] => billFrom(plan, plan.stages[1]!.first).map(({ item, count }) => ({ name: item, count }));

/** What the note and the step of a house resumed at call `part` are, and the bot by its door with `inventory`. */
function resumed(id: string, inventory: readonly { name: string; count: number }[], part: number) {
  const plan = planOf(id);
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [...inventory, { name: "dirt", count: 64 }], policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: ["dirt"] } };
  runtime.placesBuiltBlocks();
  // An older note: its count of stages is the old one, its part past where the door was.
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: { kind: plan.template.kind, template: id, site: SITE, part, prepared: true, stage: 3, stages: 4 } };
  const context: SkillContext = contextFor(runtime, { building });
  return { plan, runtime, building, context, step: stepSchema.parse({ skill: "build", template: id }) };
}

/** The floor of `plan` standing (its first stage's cells), with its door too when `withDoor`. */
function floorStands(runtime: FakeRuntime, plan: HousePlan, withDoor = false): void {
  for (const cell of stageCells(plan, plan.stages[0]!)) {
    if (withDoor || cell.role !== "door") runtime.world.set(`${cell.x},${cell.y},${cell.z}`, cell.block);
  }
}

/** Whether a call asks for the door. */
const asksDoor = (door: string) => (call: ReturnType<typeof builds>[number]): boolean => call.blocks.some((cell) => cell.block_name === door);

const detailOf = (result: SkillResult): string => ("detail" in result ? result.detail ?? "" : "");

for (const id of HOUSES) test(`a ${id} resumed with its floor standing and no door carried fails for the door alone at stage 1; with it, the door is hung in its own stage and the house ends done`, async () => {
  const door = doorOf(planOf(id));
  const { plan, runtime, context, step, building } = resumed(id, stockAfterFloor(planOf(id)), 9);
  floorStands(runtime, plan);
  const refused = await runStep(step, context);
  assert.equal(refused.status, "failed", detailOf(refused));
  assert.match(detailOf(refused), new RegExp(`^missing 1 ${door} for stage 1 of ${plan.stages.length} `, "u"));
  assert.equal(builds(runtime).length, 0, "nothing is built before the door is carried");
  // the next action from there: the door carried, the same step
  runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory, { name: door, count: 1 }] };
  const built = await runStep(step, context);
  assert.equal(built.status, "done", detailOf(built));
  const first = builds(runtime).findIndex(asksDoor(door));
  assert.ok(first >= 0 && first <= plan.stages[0]!.last, `the door goes in with the door's stage, not at the final check (call ${first})`);
  assert.equal(runtime.world.get("0,64,2"), door);
  assert.equal(building.unfinished, null);
});

test("a doorway not loaded before the walk and air after it: the walk keeps the whole bill, and the stage is chosen at the site", async () => {
  const plan = planOf("hanok");
  const door = doorOf(plan);
  const { runtime, context } = resumed("hanok", wholeBill(plan).filter(({ name }) => name !== door), plan.stages.at(-1)!.first);
  floorStands(runtime, plan);
  runtime.world.set("0,64,2", "unloaded");
  runtime.succeedEffects.navigate = () => { runtime.world.delete("0,64,2"); };
  const result = await runStep(stepSchema.parse({ skill: "build", template: "hanok", x: 0, y: 64, z: 2 }), context);
  assert.equal(result.status, "failed", detailOf(result));
  assert.match(detailOf(result), new RegExp(`^missing 1 ${door} for stage 1 of `, "u"));
  const kept = runtime.submitted.find(({ tool }) => tool === "navigate")?.input.keep_items as string[] | undefined;
  assert.ok(kept?.includes(door), `the walk keeps the door: ${JSON.stringify(kept)}`);
  assert.ok(result.bill?.some((entry: MaterialCount) => entry.item === door), `the bill holds the door: ${JSON.stringify(result.bill)}`);
});

test("a house resumed with its door standing goes on at its part's stage, with that stage's bill", async () => {
  const plan = planOf("hanok");
  const walls = plan.stages[1]!.first;
  const short = resumed("hanok", [], walls);
  floorStands(short.runtime, short.plan, true);
  const refused = await runStep(short.step, short.context);
  assert.equal(refused.status, "failed", detailOf(refused));
  assert.match(detailOf(refused), /for stage 2 of 3 /u);
  assert.deepEqual("bill" in refused ? refused.bill : undefined, billFrom(plan, walls));
  const { runtime, context, step } = resumed("hanok", wholeBill(plan), walls);
  floorStands(runtime, plan, true);
  assert.equal((await runStep(step, context)).status, "done");
  assert.equal(builds(runtime)[0]!.blocks.some((cell) => cell.block_name === doorOf(plan)), false, "the door's stage is not built again");
});
