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
import { planTemplate } from "./plan.ts";
import { nonStarters, TEMPLATES, type Template } from "./templates.ts";

type Cell = { x: number; y: number; z: number; block_name: string };

/** A runtime that keeps what the game keeps: a block placed is in the world and off the inventory, a sign placed is read standing by the next call. */
function gameLike(): { runtime: FakeRuntime; placed: Cell[]; give: (items: readonly { item: string; count: number }[]) => void } {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.blockTags = { ...runtime.blockTags, air: ["air", "replaceable"], oak_sign: ["standing_signs"], oak_wall_sign: ["wall_signs"] };
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [], policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: ["dirt"] } };
  const placed: Cell[] = [];
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input, ...rest) => {
    const settled = await submit(tool, input, ...rest);
    if (settled.state !== "settled" || settled.status !== "succeeded") return settled;
    if (tool === "place_sign") {
      const at = input as { x: number; y: number; z: number; lines: string[] };
      const front = [0, 1, 2, 3].map((line) => at.lines[line] ?? "") as unknown as SignReading["front"];
      runtime.signs = [{ position: { x: at.x, y: at.y, z: at.z }, block: "oak_sign", known: true, front, back: ["", "", "", ""] }];
      runtime.world.set(`${at.x},${at.y},${at.z}`, "oak_sign");
    }
    if (tool !== "build_structure") return settled;
    for (const cell of (input as { blocks: Cell[] }).blocks) {
      const key = `${cell.x},${cell.y},${cell.z}`;
      if (runtime.world.get(key) === cell.block_name) continue;
      runtime.world.set(key, cell.block_name);
      if (cell.block_name === "air") continue;
      placed.push(cell);
      runtime.snapshot = { ...runtime.snapshot, inventory: runtime.snapshot.inventory.map((stack) => (stack.name === cell.block_name ? { ...stack, count: stack.count - 1 } : stack)).filter((stack) => stack.count > 0) };
    }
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

/** Builds `template` with each stage's bill handed over before its step; the list of what went wrong, empty when the build is right. */
async function buildThrough(template: Template): Promise<string[]> {
  const problems: string[] = [];
  const { runtime, placed, give } = gameLike();
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  const places: KnownPlace[] = [];
  const saved: (UnfinishedHouse | null)[] = [];
  const context: SkillContext = {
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
  for (const [index, stage] of plan.stages.entries()) {
    give([...plan.stageBill(stage), { item: "dirt", count: 64 }, ...(plan.sign !== null && index === 0 ? [{ item: "oak_sign", count: 1 }] : [])]);
    const result = await runStep(step, context);
    if (index === 0 && building.unfinished !== null) plan = planTemplate(template, building.unfinished.site, building.unfinished.materials ?? {});
    if (result.status !== "done") return [...problems, `stage ${index + 1} (${stage.name}): ${JSON.stringify(result).slice(0, 400)}`];
    if (index === plan.stages.length - 1) {
      if (building.unfinished !== null) problems.push("the note is not cleared at the end");
      if (saved.at(-1) !== null) problems.push("the cleared note is not saved");
      if (!/the build is complete/u.test(result.detail)) problems.push(`the last answer: ${result.detail.slice(0, 200)}`);
      break;
    }
    const note = building.unfinished;
    if (note === null) problems.push(`no note after stage ${index + 1}`);
    else {
      if (note.template !== template.id) problems.push(`the note's template is ${note.template}`);
      if (note.stage !== index + 1) problems.push(`the note says stage ${note.stage} after stage ${index + 1}`);
      if (note.part !== plan.stages[index + 1]!.first) problems.push(`the note says part ${note.part}, the next stage starts at ${plan.stages[index + 1]!.first}`);
      if (JSON.stringify(saved.at(-1)) !== JSON.stringify(note)) problems.push(`the note of stage ${index + 1} is not saved at once`);
    }
    if (result.goesOn === undefined) problems.push(`stage ${index + 1} is done with no goesOn: ${result.detail.slice(0, 200)}`);
    const again = /\{"skill":"build"[^}]*\}/u.exec(result.detail)?.[0];
    if (again === undefined) problems.push(`stage ${index + 1} names no step to go on with`);
    else step = stepSchema.parse(JSON.parse(again));
  }
  // The land: a house of her own stands in its home plot (on its door), its box protected in it; a wall has its box alone.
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

for (const template of nonStarters(TEMPLATES).sort((left, right) => left.id.localeCompare(right.id))) {
  const what = template.structure === "house" ? "inside its home plot, its box protected, one claim sign" : "its box protected, no plot";
  test(`${template.id} is built stage after stage to its end: ${what}, its note right after each stage and cleared at the end`, async () => {
    assert.deepEqual(await buildThrough(template), []);
  });
}
