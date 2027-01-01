// Where a house built for the village goes (`village-site.ts`): the room lines, the places "beside" takes, and the areas
// of other dimensions that refuse none.
import assert from "node:assert/strict";
import test from "node:test";
import { plotBox, sharedSide } from "../../../src/world/plots.ts";
import { stepSchema, type Step } from "../actions.ts";
import { planTemplate, type Site } from "../building/plan.ts";
import { templateFor } from "../building/templates.ts";
import { sideOf } from "../land/places.ts";
import { PLOT_SIDES } from "../land/plots.ts";
import { runStep, type SkillContext } from "../skills.ts";
import { alone, AS_WAREHOUSE, buildCalls, builder, detail, homePlot, pair, THEO_DOOR, warehousePlotsOf } from "./build-as-fixtures.test.ts";
import { freeHouseRoom, warehouseRoom, warehouseSite } from "./village-site.ts";
import { AYLA_DOOR } from "./village-fixtures.test.ts";

test("the room for a warehouse names the places beside the village land, the host's home too", () => {
  const { ayla } = pair();
  const facts = { self: "Ayla", dimension: "minecraft:overworld", position: AYLA_DOOR };
  assert.match(warehouseRoom({ ...facts, areas: ayla.memory.areas, home: ayla.memory.home })!, /^room for a warehouse: .*of your home/u);
  const members = ayla.memory.areas.filter((area) => area.village === true);
  assert.match(warehouseRoom({ ...facts, areas: members, home: null })!, /south of "Theo"'s home/u);
});

test("there is no room line for a free house without village land", () => {
  const { ayla } = pair();
  const facts = { self: "Ayla", dimension: "minecraft:overworld", position: AYLA_DOOR };
  const own = ayla.memory.areas.filter((area) => area.village !== true);
  assert.equal(freeHouseRoom({ ...facts, areas: own, home: ayla.memory.home }), null);
});

test("a warehouse named beside the host's home touches it", async () => {
  const { ayla } = pair();
  const step = stepSchema.parse({ skill: "build", structure: "house", size: "small", as: "warehouse", beside: "\"Theo\"'s home", side: "south" });
  const result = await runStep(step, builder(ayla).context);
  assert.equal(result.status, "done", detail(result));
  const [plot] = warehousePlotsOf(ayla);
  const host = plotBox("home", THEO_DOOR);
  assert.ok(sharedSide(plot!, host) >= 4 && plot!.min.z > host.max.z, `south of the host's home: ${JSON.stringify(plot!.min)}`);
});

test("a warehouse named beside \"your home\", the room line's words, touches the bot's own home", async () => {
  const { ayla } = pair();
  const step = stepSchema.parse({ skill: "build", structure: "house", size: "small", as: "warehouse", beside: "your home", side: "south" });
  const result = await runStep(step, builder(ayla).context);
  assert.equal(result.status, "done", detail(result));
  const [plot] = warehousePlotsOf(ayla);
  const home = plotBox("home", AYLA_DOOR);
  assert.ok(sharedSide(plot!, home) >= 4 && plot!.min.z > home.max.z, `south of its own home: ${JSON.stringify(plot!.min)}`);
});

// What the code does now, no spec decides it: `readWish` reads a place in a `beside` only by its " of your ", which the room line never puts before a member's plot.
test("a warehouse \"beside\" the room line's words for a member's plot, south of \"Theo\"'s home, is refused as no plot of this land and nothing is reserved, where \"south of your home\" is read as that side of its own home and built (the join of main's side wish in beside and the collaboration track's member plots in the room line)", async () => {
  const member = pair().ayla;
  const refused = await runStep(stepSchema.parse({ skill: "build", structure: "house", size: "small", as: "warehouse", beside: `south of "Theo"'s home` }), builder(member).context);
  assert.match(detail(refused), /^you have no "south of \\"Theo\\"'s home" on this land, only home, "Theo"'s home; room for a warehouse: /u);
  assert.deepEqual([refused.status, warehousePlotsOf(member), buildCalls(member)], ["failed", [], 0]);
  const own = pair().ayla;
  const built = await runStep(stepSchema.parse({ skill: "build", structure: "house", size: "small", as: "warehouse", beside: "south of your home" }), builder(own).context);
  assert.equal(built.status, "done", detail(built));
  assert.deepEqual(warehousePlotsOf(own).map((plot) => plot.plot?.centre), [{ x: 0, y: 64, z: 17 }]);
});

/** A warehouse step beside a side word, with or without its `side`. */
const sideStep = (beside: string, side?: string) => stepSchema.parse({ skill: "build", structure: "house", size: "small", as: "warehouse", beside, ...(side !== undefined && { side }) });

// Second bench (25 Dec): 17 of 40 builds sent "beside":"north" with no "side" (the room line says "north of your home"), and the
// step refused it. A side word beside is that side of the land: the room line's place there, of the one plot that has one.
for (const row of PLOT_SIDES.flatMap((side) => [{ side, same: false }, { side, same: true }])) {
  const { side, same } = row;
  test(`a warehouse "beside": "${side}" ${same ? `with the same "side" ` : "with no \"side\" "}takes the room line's ${side} place of the one plot that has one`, async () => {
    const { ayla } = alone();
    const result = await runStep(sideStep(side, same ? side : undefined), builder(ayla).context);
    assert.equal(result.status, "done", detail(result));
    const [plot] = warehousePlotsOf(ayla);
    assert.equal(sideOf(homePlot(AYLA_DOOR), plot!.plot!.centre), side, `on the ${side} of the home: ${JSON.stringify(plot!.min)}`);
  });
}

test("the bench's answer on the bench's land, \"beside\": \"north\" alone, takes the room line's one north place, not a refusal", async () => {
  // The room line names six places, and only Ayla's home has one of them on the north: Theo's north is not named, so not refused.
  const { ayla } = pair();
  const result = await runStep(sideStep("north"), builder(ayla).context);
  assert.equal(result.status, "done", detail(result));
  const [plot] = warehousePlotsOf(ayla);
  assert.equal(sideOf(homePlot(AYLA_DOOR), plot!.plot!.centre), "north");
});

test("a side word beside with a \"side\" that contradicts it builds nothing and names both", async () => {
  const { ayla } = alone();
  const result = await runStep(sideStep("north", "south"), builder(ayla).context);
  assert.equal(result.status, "failed");
  assert.match(detail(result), /"north".*"south"|"south".*"north"/u);
  assert.equal(buildCalls(ayla), 0);
  assert.equal(warehousePlotsOf(ayla).length, 0);
});

test("a side word beside where the room line names two plots on that side refuses, naming both plots", async () => {
  const { ayla } = pair();
  // Another bot's claim covers the west of Ayla's home: four of her places are left, so the room line's six reach Theo's north.
  ayla.runtime.areas.push({ regionId: 90, label: "chest", owner: "Mo", min: { x: AYLA_DOOR.x - 40, y: -64, z: AYLA_DOOR.z - 40 }, max: { x: AYLA_DOOR.x - 11, y: 320, z: AYLA_DOOR.z + 40 }, dimension: "overworld" });
  const result = await runStep(sideStep("north"), builder(ayla).context);
  assert.equal(result.status, "failed");
  assert.match(detail(result), /your home and "Theo"'s home both have a place on the north side/u);
  assert.equal(buildCalls(ayla), 0);
  assert.equal(warehousePlotsOf(ayla).length, 0);
});

test("a side word beside with no place on that side refuses, with the room line, and builds nothing", async () => {
  const { ayla } = alone();
  // Another bot's claim covers the whole north of the home: no warehouse place there.
  ayla.runtime.areas.push({ regionId: 90, label: "chest", owner: "Mo", min: { x: AYLA_DOOR.x - 40, y: -64, z: AYLA_DOOR.z - 40 }, max: { x: AYLA_DOOR.x + 40, y: 320, z: AYLA_DOOR.z - 11 }, dimension: "overworld" });
  const result = await runStep(sideStep("north"), builder(ayla).context);
  assert.equal(result.status, "failed");
  assert.match(detail(result), /no room for a warehouse/u);
  assert.equal(buildCalls(ayla), 0);
});

test("a side word beside with no \"as\" keeps its answer: a move's words, not a warehouse place", async () => {
  const { ayla } = alone();
  const step = stepSchema.parse({ skill: "build", structure: "house", size: "small", beside: "north" });
  const result = await runStep(step, builder(ayla).context);
  assert.equal(result.status, "failed");
  assert.match(detail(result), /for moving next to someone you agreed to live with/u);
});

test("a protected area or a claim of another dimension in the site's columns refuses no warehouse, at its choice or at its build", async () => {
  const { ayla } = pair();
  const huge = { min: { x: -200, y: 0, z: -200 }, max: { x: 200, y: 128, z: 200 } };
  ayla.runtime.areas.push({ regionId: 90, label: "portal", owner: "Zed", ...huge, dimension: "the_nether" });
  const claim = { owner: "Zed", sign: { x: 0, y: 64, z: 0 }, ...huge, dimension: "minecraft:the_nether" };
  const { context } = builder(ayla, { claims: [claim] as unknown as NonNullable<SkillContext["claims"]> });
  const planAt = (site: Site) => planTemplate(templateFor("medieval-small")!, site);
  const found = await warehouseSite(context, AS_WAREHOUSE as Extract<Step, { skill: "build" }>, planAt, null);
  assert.ok(found !== null && "door" in found, JSON.stringify(found));
  const built = await runStep(AS_WAREHOUSE, context);
  assert.equal(built.status, "done", detail(built));
});
