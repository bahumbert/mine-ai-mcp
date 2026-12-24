// Tests of the door a resumed house takes from the step that resumes it (plan 2026-12-24-r64-houses-and-pens Task 4, spec D3):
// the door the step names replaces the house's own when it is carried or craftable now, and not otherwise.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { planTemplate } from "../building/plan.ts";
import { stageCells } from "../building/stage-progress.ts";
import { TEMPLATES } from "../building/templates.ts";
import { runStep, type UnfinishedHouse } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { builds, contextFor, HOUSE_RECIPES } from "./skill-fixtures.test.ts";

const MINKA = TEMPLATES.get("minka")!;
const SITE = { door: { x: 0, y: 64, z: 2 }, facing: "north" } as const;
const MATERIALS = { door: "oak_door", wall: "dirt" };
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
 * door is craftable from the logs when `craftable`. The finish stage's cobblestone is not carried, so the house is kept.
 */
function minkaRuntime(inventory: readonly { name: string; count: number }[], craftable: boolean): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [...inventory, { name: "crafting_table", count: 1 }] };
  runtime.recipes = craftable ? { ...HOUSE_RECIPES, ...DARK_OAK_RECIPES } : HOUSE_RECIPES;
  runtime.blockTags = { ...runtime.blockTags, dark_oak_door: ["doors", "mob_interactable_doors"] };
  return runtime;
}

/** The step the model sends to resume the minka with its dark oak door. */
const RESUMING_STEP = stepSchema.parse({ skill: "build", template: "minka", materials: { door: "dark_oak_door" } });

async function resume(runtime: FakeRuntime, step = RESUMING_STEP) {
  const context = contextFor(runtime, { style: "medieval", building: { unfinished: RESUMED } });
  await runStep(step, context);
  return context;
}

const doorsPlaced = (runtime: FakeRuntime): string[] => builds(runtime).flatMap((call) => call.blocks.map((cell) => cell.block_name)).filter((name) => name.endsWith("_door"));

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
  // the cobblestone comes: the next step, naming no door, hangs the carried one on the finish stage
  runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory, { name: "cobblestone", count: 1 }] };
  await runStep(stepSchema.parse({ skill: "build", template: "minka" }), context);
  assert.ok(doorsPlaced(runtime).includes("dark_oak_door"), "the next step hangs the door");
});
