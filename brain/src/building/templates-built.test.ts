// Every shipped template is built to its end on the fake runtime, stage after stage (merge of main into level 6, Task 8:
// four templates could be planned and never built, their claim sign standing on a cell of the house). The templates are
// the files of `brain/building-templates/` as `TEMPLATES` loads them: a new file is built here with no line added.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { Body } from "../body.ts";
import type { KnownPlace } from "../mind.ts";
import type { SignReading } from "../runtime-client.ts";
import { runStep, type SkillContext, type UnfinishedHouse } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { houseBox } from "./house-site.ts";
import { type HousePlan, planTemplate } from "./plan.ts";
import { nonStarters, TEMPLATES, type Template } from "./templates.ts";

type Cell = { x: number; y: number; z: number; block_name: string };
/** `afterBuild`: told each block list the runtime settled as built, so a test can cut the call right after a part. */
type Hooks = { afterBuild?: (blocks: Cell[]) => void };

/** A runtime that keeps what the game keeps: a block placed is in the world and off the inventory, a sign placed is read standing by the next call. */
function gameLike(hooks: Hooks = {}): { runtime: FakeRuntime; placed: Cell[]; give: (items: readonly { item: string; count: number }[]) => void } {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.blockTags = { ...runtime.blockTags, air: ["air", "replaceable"], oak_sign: ["standing_signs"], oak_wall_sign: ["wall_signs"] };
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [], policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: ["dirt"] } };
  runtime.placesBuiltBlocks();
  const placed: Cell[] = [];
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input, ...rest) => {
    const asked = tool === "build_structure" ? (input as { blocks: Cell[] }).blocks.filter((cell) => cell.block_name !== "air" && runtime.world.get(`${cell.x},${cell.y},${cell.z}`) !== cell.block_name) : [];
    const settled = await submit(tool, input, ...rest);
    if (settled.state !== "settled" || settled.status !== "succeeded") return settled;
    if (tool === "place_sign") {
      const at = input as { x: number; y: number; z: number; lines: string[] };
      const front = [0, 1, 2, 3].map((line) => at.lines[line] ?? "") as unknown as SignReading["front"];
      runtime.signs = [{ position: { x: at.x, y: at.y, z: at.z }, block: "oak_sign", known: true, front, back: ["", "", "", ""] }];
      runtime.world.set(`${at.x},${at.y},${at.z}`, "oak_sign");
    }
    if (tool !== "build_structure") return settled;
    placed.push(...asked);
    hooks.afterBuild?.((input as { blocks: Cell[] }).blocks);
    return settled;
  };
  const give = (items: readonly { item: string; count: number }[]) => {
    const inventory = runtime.snapshot.inventory.map((stack) => ({ ...stack }));
    for (const { item, count } of items) {
      const have = inventory.find((stack) => stack.name === item);
      if (have) have.count += count;
      else inventory.push({ name: item, count });
    }
    runtime.snapshot = { ...runtime.snapshot, inventory };
  };
  return { runtime, placed, give };
}

/**
 * The calls the skill makes. The skill stops between stages only for a shortfall of what the next stage bills, so a stage
 * that bills nothing (the finish that only clears air) runs in the call of the stage before it.
 */
function callsOf(plan: HousePlan): number[][] {
  const calls: number[][] = [];
  plan.stages.forEach((stage, index) => {
    if (index > 0 && plan.stageBill(stage).length === 0) calls.at(-1)!.push(index);
    else calls.push([index]);
  });
  return calls;
}

/** What a call that ends before the last stage leaves: the note names the next stage's first part, saved at once, and the answer goes on. */
function afterCallProblems(
  template: Template, plan: HousePlan, last: number, detail: string, goesOn: string | undefined,
  building: { unfinished: UnfinishedHouse | null }, saved: (UnfinishedHouse | null)[],
): string[] {
  const problems: string[] = [];
  const note = building.unfinished;
  if (note === null) problems.push(`no note after stage ${last + 1}`);
  else {
    if (note.template !== template.id) problems.push(`the note's template is ${note.template}`);
    if (note.stage !== last + 1) problems.push(`the note says stage ${note.stage} after stage ${last + 1}`);
    if (note.part !== plan.stages[last + 1]!.first) problems.push(`the note says part ${note.part}, the next stage starts at ${plan.stages[last + 1]!.first}`);
    if (JSON.stringify(saved.at(-1)) !== JSON.stringify(note)) problems.push(`the note of stage ${last + 1} is not saved at once`);
  }
  if (goesOn === undefined) problems.push(`stage ${last + 1} is done with no goesOn: ${detail.slice(0, 200)}`);
  return problems;
}

/**
 * Builds `template` call after call, each call's bill handed over before its step; the list of what went wrong, empty when
 * the build is right. `interrupt`: the call that runs an air-only finish is cut right after the part before that finish,
 * and the note it leaves is taken up again with nothing carried.
 */
async function buildThrough(template: Template, interrupt = false): Promise<string[]> {
  const problems: string[] = [];
  const hooks: Hooks = {};
  const { runtime, placed, give } = gameLike(hooks);
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  const places: KnownPlace[] = [];
  const saved: (UnfinishedHouse | null)[] = [];
  let context: SkillContext = {
    runtime, body: new Body(runtime, () => undefined), signal: new AbortController().signal, style: "medieval", self: "Ayla", building,
    saveUnfinished: () => saved.push(structuredClone(building.unfinished)), remember: (place) => places.push(place), ownHouses: () => places.filter((place) => place.house !== undefined),
  };
  const house = template.structure === "house";
  const first = stepSchema.parse(house ? { skill: "build", template: template.id, own: true } : { skill: "build", structure: template.structure, template: template.id, x: 10, y: 64, z: 3, facing: "east" });
  // The site the skill chooses is known from its first answer: the refusal of a build with nothing carried.
  const refused = await runStep(first, context);
  const site = refused.status === "stopped" ? undefined : refused.site;
  if (refused.status !== "failed" || site === undefined) return [`the first call with nothing carried: ${JSON.stringify(refused).slice(0, 300)}`];
  if (building.unfinished !== null || runtime.areas.length > 0) problems.push("a refused first call left a note or an area");
  const [x, y, z] = site.split(",").map(Number) as [number, number, number];
  const facing = house ? /facing (north|south|east|west)/u.exec(refused.detail)?.[1] ?? "north" : "east";
  let plan = planTemplate(template, { door: { x, y, z }, facing: facing as "north" });
  let step = first;
  let interrupted = false;
  const calls = callsOf(plan);
  for (const [callIndex, members] of calls.entries()) {
    const head = plan.stages[members[0]!]!, finish = members.length > 1;
    const last = members.at(-1)!;
    give([...plan.stageBill(head), { item: "dirt", count: 64 }, ...(plan.sign !== null && members[0] === 0 ? [{ item: "oak_sign", count: 1 }] : [])]);
    if (interrupt && finish && !interrupted) {
      // The part before the finish: its last batch settling is the cut, so the finish is never started in this call.
      const keys = new Set(plan.batches[head.last]!.map((cell) => `${cell.x},${cell.y},${cell.z}`));
      const controller = new AbortController();
      hooks.afterBuild = (blocks) => {
        if (!blocks.some((cell) => keys.has(`${cell.x},${cell.y},${cell.z}`))) return;
        hooks.afterBuild = undefined;
        controller.abort();
      };
      context = { ...context, signal: controller.signal };
    }
    const result = await runStep(step, context);
    if (callIndex === 0 && building.unfinished !== null) plan = planTemplate(template, building.unfinished.site, building.unfinished.materials ?? {});
    if (interrupt && finish && !interrupted) {
      if (result.status !== "stopped") return [...problems, `the cut did not stop the call before its finish: ${JSON.stringify(result).slice(0, 300)}`];
      interrupted = true;
      context = { ...context, signal: new AbortController().signal };
      const note = building.unfinished, next = plan.stages[members[1]!]!;
      if (note === null) problems.push("no note after the cut before the finish");
      else {
        if (note.stage !== members[1]) problems.push(`the note says stage ${note.stage}, the finish is stage ${members[1]}`);
        if (note.part !== next.first) problems.push(`the note says part ${note.part}, the finish starts at ${next.first}`);
        if (JSON.stringify(saved.at(-1)) !== JSON.stringify(note)) problems.push("the note of the cut is not saved at once");
      }
      runtime.snapshot = { ...runtime.snapshot, inventory: [] };
      const resumed = await runStep(first, context);
      if (resumed.status !== "done") return [...problems, `taken up again with nothing carried: ${JSON.stringify(resumed).slice(0, 400)}`];
      if (!/the build is complete/u.test(resumed.detail)) problems.push(`the answer taken up again: ${resumed.detail.slice(0, 200)}`);
      if (building.unfinished !== null) problems.push("the note is not cleared after the finish taken up again");
      break;
    }
    if (result.status !== "done") return [...problems, `stage ${members[0]! + 1} (${head.name}): ${JSON.stringify(result).slice(0, 400)}`];
    if (last === plan.stages.length - 1) {
      if (building.unfinished !== null) problems.push("the note is not cleared at the end");
      if (saved.at(-1) !== null) problems.push("the cleared note is not saved");
      if (!/the build is complete/u.test(result.detail)) problems.push(`the last answer: ${result.detail.slice(0, 200)}`);
      break;
    }
    problems.push(...afterCallProblems(template, plan, last, result.detail, result.goesOn, building, saved));
    const again = /\{"skill":"build"[^}]*\}/u.exec(result.detail)?.[0];
    if (again === undefined) problems.push(`stage ${last + 1} names no step to go on with`);
    else step = stepSchema.parse(JSON.parse(again));
  }
  return [...problems, ...landProblems(template, plan, runtime, placed, places)];
}

/** What the build leaves standing: a house of her own in its home plot (on its door) with its box protected in it; a wall with its box alone. */
function landProblems(template: Template, plan: HousePlan, runtime: FakeRuntime, placed: Cell[], places: KnownPlace[]): string[] {
  const problems: string[] = [];
  const house = template.structure === "house";
  const plots = runtime.areas.filter((area) => area.plot !== undefined);
  const boxes = runtime.areas.filter((area) => area.plot === undefined);
  const box = houseBox(plan.batches.flat());
  if (boxes.length !== 1) problems.push(`${boxes.length} boxes protected`);
  const kept = boxes[0];
  if (kept !== undefined) {
    const outside = placed.filter((cell) => cell.x < kept.min.x || cell.x > kept.max.x || cell.y < kept.min.y || cell.y > kept.max.y || cell.z < kept.min.z || cell.z > kept.max.z);
    if (outside.length > 0) problems.push(`${outside.length} placed cells are outside the protected box`);
    if (JSON.stringify([kept.min, kept.max]) !== JSON.stringify([box.min, box.max])) problems.push(`the protected box ${JSON.stringify([kept.min, kept.max])} is not the plan's ${JSON.stringify([box.min, box.max])}`);
  }
  if (!house && plots.length !== 0) problems.push(`a ${template.structure} reserved ${plots.length} plot(s)`);
  if (house) {
    const plot = plots[0];
    if (plots.length !== 1 || plot?.plot?.kind !== "home") problems.push(`${plots.length} plots, the first of kind ${plot?.plot?.kind}`);
    if (plot !== undefined && kept !== undefined) {
      if (JSON.stringify(plot.plot!.centre) !== JSON.stringify(plan.site.door)) problems.push(`the plot's centre ${JSON.stringify(plot.plot!.centre)} is not the door ${JSON.stringify(plan.site.door)}`);
      if (kept.landId !== plot.regionId) problems.push(`the box's land is ${kept.landId}, the plot is ${plot.regionId}`);
      if (kept.min.x < plot.min.x || kept.max.x > plot.max.x || kept.min.z < plot.min.z || kept.max.z > plot.max.z) problems.push("the house box leaves its home plot");
    }
    if (places.filter((place) => place.house !== undefined && place.own === true).length !== 1) problems.push(`${places.length} places remembered`);
    const signs = runtime.submitted.filter((call) => call.tool === "place_sign").length;
    if (signs !== 1) problems.push(`${signs} claim signs placed`);
  }
  const missing = plan.batches.flat().filter((cell) => cell.block !== "air" && runtime.world.get(`${cell.x},${cell.y},${cell.z}`) !== cell.block).length;
  if (missing > 0) problems.push(`${missing} planned cells do not stand at the end`);
  return problems;
}

test("the folder's templates are all here: houses and walls", () => {
  const shipped = nonStarters(TEMPLATES);
  assert.ok(shipped.length >= 17, `${shipped.length} templates loaded`);
  assert.ok(shipped.some((template) => template.structure !== "house"), "a wall template is loaded");
});

const shipped = nonStarters(TEMPLATES).sort((left, right) => left.id.localeCompare(right.id));
/** A house whose last stage bills nothing: its finish only clears air, so the skill runs it in the call before it. Derived from the plan. */
const airOnlyFinish = (template: Template) => {
  const plan = planTemplate(template, { door: { x: 10, y: 64, z: 3 }, facing: "north" });
  return plan.stages.length > 1 && plan.stageBill(plan.stages.at(-1)!).length === 0;
};

for (const template of shipped) {
  const what = template.structure === "house" ? "inside its home plot, its box protected, one claim sign" : "its box protected, no plot";
  test(`${template.id} is built stage after stage to its end: ${what}, its note right after each stage and cleared at the end`, async () => {
    assert.deepEqual(await buildThrough(template), []);
  });
}

/** One such house of each stage kind, declared and derived: the cut is taken up by the skill the same way for every template of a kind. */
const cutBeforeFinish = [true, false].flatMap((declared) => shipped.filter((template) => (template.stages !== undefined) === declared && airOnlyFinish(template)).slice(0, 1));

test("a shipped template ends in an air-only stage, so the cut before it is tested", () => {
  assert.ok(cutBeforeFinish.length > 0);
});

for (const template of cutBeforeFinish) {
  test(`${template.id} cut right before its air-only finish is taken up again with nothing carried and ends complete, its note at the finish`, async () => {
    assert.deepEqual(await buildThrough(template, true), []);
  });
}
